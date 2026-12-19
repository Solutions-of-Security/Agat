import type { ConnectionKind } from "./connectionDirectory";

export type UsageSection = "assignments" | "history";
type Assignment =
  | {kind:"agent"; id:string; name:string}
  | {kind:"model"; id:string; name:string; revision:number; enabled:boolean};
type Call = {id:string; createdAt:string; status:string} & (
  | {kind:"model"; runId:string|null; revision:number}
  | {kind:"mcp"; runId:string|null}
  | {kind:"a2a"}
);
export type UsageItem = Assignment | Call;
export type UsagePage = {items: UsageItem[]; next: string | null};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function validId(id: unknown) {
  return typeof id === "string" && uuid.test(id);
}
function revision(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
function matches(item: UsageItem, kind: ConnectionKind, section: UsageSection) {
  if (!item || typeof item !== "object" || typeof item.id !== "string") return false;
  if (section === "assignments") {
    if (!("name" in item) || !item.name || typeof item.name !== "string" || "createdAt" in item) return false;
    if (kind === "model") return item.kind === "agent" && /^[a-zA-Z0-9_-]{1,128}$/.test(item.id);
    return kind === "a2a" && item.kind === "model" && validId(item.id)
      && revision(item.revision) && typeof item.enabled === "boolean";
  }
  if (!("createdAt" in item) || "name" in item || item.kind !== kind || !validId(item.id)
    || typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt))
    || typeof item.status !== "string" || !item.status) return false;
  return item.kind === "a2a" || ((item.runId === null || validId(item.runId))
    && (item.kind !== "model" || revision(item.revision)));
}

export type UsageCursor = { id: string; createdAt: string | null; ids: string[] };
export function nextUsageCursor(page: UsagePage): UsageCursor | null {
  const last = page.items.at(-1);
  return page.next && last ? {id: page.next, createdAt: "createdAt" in last ? last.createdAt : null,
    ids: page.items.map(item => item.id)} : null;
}

export function checkedUsage(page: UsagePage, kind: ConnectionKind, section: UsageSection, cursors: UsageCursor[]) {
  if (!Array.isArray(page?.items) || page.items.length > 30) throw new Error();
  const seen = new Set(cursors.flatMap(cursor => cursor.ids));
  let prior: Pick<UsageCursor,"createdAt"|"id"> | undefined = cursors.at(-1);
  for (const item of page.items) {
    if (!matches(item,kind,section) || seen.has(item.id)) throw new Error();
    if ("createdAt" in item) {
      if (prior?.createdAt && (item.createdAt > prior.createdAt
        || (item.createdAt === prior.createdAt && item.id >= prior.id))) throw new Error();
      prior = item;
    }
    seen.add(item.id);
  }
  if (page.next !== null && (page.items.length !== 30 || page.next !== page.items.at(-1)?.id)) throw new Error();
  return page;
}
