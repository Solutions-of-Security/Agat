import type { ConnectionKind, DirectoryEntry } from "./connectionDirectory";

const common = ["configured","disabled","channel-disabled","invalid-settings"] as const;
const codes = {
  model:[...common,"project-denied","archived","binding-unavailable","key-missing","endpoint-blocked"],
  a2a:[...common,"direct-denied","endpoint-blocked","input-unavailable","oidc-required"],
  mcp:[...common,"catalog-failed","catalog-invalid","catalog-empty","catalog-pending","catalog-expired",
    "policy-unknown","emergency-deny","mcp-http-denied","sandbox-unavailable"],
} as const;

export type StatusCode = typeof codes[ConnectionKind][number];
export type LocalStatus = {
  kind:ConnectionKind; id:string; scope:"local"; checkedAt:string; updatedAt:string;
  code:StatusCode; revision:number|string; lastSyncAt?:string|null; catalogExpiresAt?:string|null;
};

function instant(s: unknown): s is string {
  return typeof s==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)
    && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
}

function catalogStatus(data: LocalStatus, transport: string) {
  const {lastSyncAt:sync,catalogExpiresAt:expiry,code} = data;
  if (transport!=="http") return code!=="catalog-expired" && code!=="catalog-pending" && code!=="mcp-http-denied";
  if (code==="catalog-pending") return sync===null;
  if (code==="catalog-expired") return sync!==null && (!expiry || expiry<=data.checkedAt);
  if (code==="configured" || code==="catalog-empty") return sync!==null && !!expiry && expiry>data.checkedAt;
  return true;
}

// Check identity and version before attaching a result to a directory snapshot.
// Never interpret an unknown diagnostic as proof that the connection works.
export function checkedStatus(data: LocalStatus, entry: DirectoryEntry) {
  if (!data || typeof data!=="object" || data.scope!=="local" || data.kind!==entry.kind || data.id!==entry.id ||
    !instant(data.checkedAt) || !instant(data.updatedAt) || !(codes[entry.kind] as readonly string[]).includes(data.code) ||
    Object.keys(data).length!==(entry.kind==="mcp" ? 9 : 7)) throw new Error();
  if (entry.kind==="mcp" && (!(data.lastSyncAt===null || instant(data.lastSyncAt)) ||
      !(data.catalogExpiresAt===null || instant(data.catalogExpiresAt)) ||
      typeof data.revision!=="string" || !/^[0-9a-f]{64}$/.test(data.revision))) throw new Error();
  if (entry.kind==="model" && (typeof data.revision!=="number" || !Number.isSafeInteger(data.revision)
    || data.revision<1)) throw new Error();
  if (entry.kind==="a2a" && data.revision!==data.updatedAt) throw new Error();
  const revision = entry.kind==="model" ? entry.revision : entry.kind==="mcp" ? entry.settingsRevision : entry.updatedAt;
  if (data.revision!==revision || data.updatedAt!==entry.updatedAt) return "changed" as const;
  // A transport switch can invalidate the catalog. Only use the old
  // transport to interpret a result from the same settings revision.
  if (entry.kind==="mcp" && !catalogStatus(data,entry.transport)) throw new Error();
  const archived = entry.kind==="model" && !!entry.archived;
  if (archived!==(data.code==="archived") || (!archived && !entry.enabled)!==(data.code==="disabled") ||
    (!entry.channelEnabled && data.code==="configured")) return "changed" as const;
  return data;
}
