import type { ConnectionKind } from "./connectionDirectory";

export type UsageSection = "assignments" | "history" | "changes";
type Assignment =
  | {kind:"agent"; id:string; name:string}
  | {kind:"model"; id:string; name:string; revision:number; enabled:boolean};
type Call = {id:string; createdAt:string; status:string} & (
  | {kind:"model"; runId:string|null; revision:number}
  | {kind:"mcp"; runId:string|null}
  | {kind:"a2a"}
);
type BaseAction = "create" | "update" | "disable";
type Change = {id:string; createdAt:string; actor:string|null} & (
  | {kind:"model"; revision:number; action:BaseAction|"rotate"|"tariff"|"retire"|"restore"}
  | {kind:"mcp"; revision:string|null; enabled:boolean|null; action:BaseAction|"delete"|"policy"}
  | {kind:"a2a"; revision:string|null; enabled:boolean|null; action:BaseAction|"delete"}
);
export type UsageItem = Assignment | Call | Change;
export type UsagePage = {items: UsageItem[]; next: string | null};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function validId(id: unknown) {
  return typeof id === "string" && uuid.test(id);
}
function revision(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
function timestamp(s: unknown) {
  return typeof s==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)
    && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
}
function matchesChange(item: Change, kind: ConnectionKind) {
  if (item.kind!==kind || !timestamp(item.createdAt) ||
    !(item.actor===null || (typeof item.actor==="string" && item.actor.length<=200 && item.actor.trim()))) return false;
  const common = ["create","update","disable"];
  // Only the audit projection belongs in the directory.
  if (item.kind==="model") {
    return Object.keys(item).length===6 && validId(item.id) && revision(item.revision)
      && [...common,"rotate","tariff","retire","restore"].includes(item.action);
  }
  return Object.keys(item).length===7 && /^[1-9][0-9]{0,18}$/.test(item.id) && BigInt(item.id)<=9223372036854775807n
    && (item.enabled===null || typeof item.enabled==="boolean")
    && !(item.action==="disable" && item.enabled===true)
    && (common.includes(item.action) || item.action==="delete" || (item.kind==="mcp" && item.action==="policy"))
    && (item.revision===null || (item.kind==="mcp" ? typeof item.revision==="string" && /^[a-f0-9]{64}$/.test(item.revision)
      : timestamp(item.revision)));
}
function matches(item: UsageItem, kind: ConnectionKind, section: UsageSection) {
  if (!item || typeof item !== "object" || typeof item.id !== "string") return false;
  if (section==="changes") return "action" in item && matchesChange(item,kind);
  if ("action" in item) return false;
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

type Position = {id:string; createdAt:string|null; revision:number|null};
export type UsageCursor = Position & {ids: string[]};
function position(item: UsageItem): Position {
  return {id:item.id, createdAt:"createdAt" in item ? item.createdAt : null,
    revision:"action" in item && item.kind==="model" ? item.revision : null};
}

function follows(item: Position, prior: Position, section: UsageSection) {
  if (section==="changes") {
    // The event sequence is authoritative, including during clock skew.
    if (item.revision===null) return BigInt(item.id)<BigInt(prior.id);
    if (prior.revision===null) return false;
    if (item.revision!==prior.revision) return item.revision<prior.revision;
  }
  return item.createdAt!==null && prior.createdAt!==null && (item.createdAt<prior.createdAt
    || (item.createdAt===prior.createdAt && item.id<prior.id));
}
export function nextUsageCursor(page: UsagePage): UsageCursor | null {
  const last = page.items.at(-1);
  return page.next && last ? {...position(last),
    ids: page.items.map(item => item.id)} : null;
}

export function checkedUsage(page: UsagePage, kind: ConnectionKind, section: UsageSection, cursors: UsageCursor[]) {
  if (!Array.isArray(page?.items) || page.items.length > 30) throw new Error();
  const seen = new Set(cursors.flatMap(cursor => cursor.ids));
  let prior: Position | undefined = cursors.at(-1);
  for (const item of page.items) {
    if (!matches(item,kind,section) || seen.has(item.id)) throw new Error();
    if ("createdAt" in item) {
      const current = position(item);
      if (prior && !follows(current,prior,section)) throw new Error();
      prior = current;
    }
    seen.add(item.id);
  }
  if (page.next !== null && (page.items.length !== 30 || page.next !== page.items.at(-1)?.id)) throw new Error();
  return page;
}
