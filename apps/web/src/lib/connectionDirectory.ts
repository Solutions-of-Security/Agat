import { activeProjectRevision, localSessionRevision } from "./auth";

export function connectionIsCurrent() {
  const project = activeProjectRevision();
  const session = localSessionRevision();
  return () => project === activeProjectRevision() && session === localSessionRevision();
}

export function connectionContext(signal?: AbortSignal) {
  const current = connectionIsCurrent();
  function checkContext() {
    signal?.throwIfAborted();
    if (!current())
      throw new DOMException("Сменился проект или сеанс", "AbortError");
  }
  return checkContext;
}

export const connectionKinds = ["model", "a2a", "mcp"] as const;
export type ConnectionKind = typeof connectionKinds[number];
export type ConnectionFilter = ConnectionKind | "all";

export type DirectoryEntry = {
  id: string;
  name: string;
  enabled: boolean;
  channelEnabled: boolean;
  updatedAt: string;
} & (
  | { kind: "model"; archived?: true; provider: string | null; model: string | null; reference: string; revision: number }
  | { kind: "a2a"; skillId: string }
  | { kind: "mcp"; namespace: string; transport: string; settingsRevision: string }
);

export type DirectoryPage = { items: DirectoryEntry[]; next: string | null };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function nonempty(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

function valid(entry: DirectoryEntry) {
  if (!entry || typeof entry.id !== "string" || !uuid.test(entry.id) || !nonempty(entry.name)
    || typeof entry.enabled !== "boolean" || typeof entry.channelEnabled !== "boolean"
    || !nonempty(entry.updatedAt) || !Number.isFinite(Date.parse(entry.updatedAt))) return false;
  switch (entry.kind) {
    case "model":
      return (entry.archived === undefined || (entry.archived === true && !entry.enabled))
        && entry.reference === "connection:" + entry.id && Number.isSafeInteger(entry.revision) && entry.revision > 0
        && ((entry.provider === null && entry.model === null && !entry.channelEnabled)
          || (nonempty(entry.provider) && nonempty(entry.model)));
    case "a2a":
      return nonempty(entry.skillId);
    case "mcp":
      return nonempty(entry.namespace) && nonempty(entry.transport) && typeof entry.settingsRevision === "string"
        && /^[a-f0-9]{64}$/.test(entry.settingsRevision);
    default:
      return false;
  }
}

export function entryKey(entry: DirectoryEntry) {
  return entry.kind + "." + entry.id;
}

// The server orders by kind, then by id. A late, malformed or repeated
// page must not silently redirect the operator to a different record.
export function checkedDirectory(page: DirectoryPage, filter: ConnectionFilter, after?: string) {
  if (!Array.isArray(page?.items) || page.items.length > 30) throw new Error();
  let previous = after;
  for (const item of page.items) {
    if (!valid(item) || (filter !== "all" && item.kind !== filter)) throw new Error();
    if (previous) {
      const [kind, id] = previous.split(".");
      const prior = connectionKinds.findIndex(value => value === kind);
      const current = connectionKinds.indexOf(item.kind);
      if (prior < 0 || !id || prior > current || (prior === current && id >= item.id)) throw new Error();
    }
    previous = entryKey(item);
  }
  if (page.next !== null && (page.items.length !== 30 || page.next !== previous)) throw new Error();
  return page;
}
