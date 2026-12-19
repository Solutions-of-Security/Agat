import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BusinessReportDecisionError } from "./business-report-decisions.js";
import { packGoldenInput, type PackGoldenInput } from "./process-pack-golden.js";
import { releaseTarget, type ReleaseTarget } from "./process-pack-release.js";
import { parseStrictJsonText } from "./strict-json.js";
import type { SyncDatabase } from "./sync-database.js";

export const PACK_DECISION = "process.pack.decision";
export const releaseActions = ["draft", "verify", "review", "approve", "reject", "publish", "observe", "rollback"] as const;
export type ReleaseAction = typeof releaseActions[number];

type Change = { action: "draft"; candidate: ReleaseTarget & {candidateSha256:string} }
  | { action: "verify"; evidence: PackGoldenInput & {goldenSha256:string; outcomeSha256:string} }
  | { action: "review"; policySha256:string }
  | { action: "approve" | "reject" | "publish" | "observe" | "rollback" };
export type Decision = Change & {requestId:string; expectedRevision:string|null};
export type Actor = { key:string; identity:"local"|"oidc" };
export type Health = "current" | "changed" | "file_unavailable";
export type Entry = { decision:Decision; actor:Actor; revision:string; createdAt:string; id:number; health?:Health };
export type Status = "draft" | "verified" | "reviewed" | "approved" | "rejected" | "published" | "rolled_back";
export interface Proposal {
  status: Status;
  candidate: Extract<Change, {action:"draft"}>["candidate"];
  author: Actor;
  evidence?: Extract<Change, {action:"verify"}>["evidence"];
  policySha256?: string;
}
export interface Journal {
  current: Proposal | null;
  latest: Entry | null;
  requests: Map<string,Entry>;
  publication: {revision:string; publishedAt:string; lastCheckedAt:string; health:Health; observations:number} | null;
}

const record = (v: unknown): v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const requestId = (v: unknown): v is string => typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
export const digest = (value:unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const invalidJournal = () => new BusinessReportDecisionError("pack_journal",
  "Не удалось подтвердить историю согласований. Проверьте журнал проекта.", 409);

export function readDecision(raw: unknown): Decision {
  const invalid = () => new BusinessReportDecisionError("pack_decision", "Проверьте действие, номер запроса и версию согласования.");
  if (!record(raw) || !requestId(raw.requestId) || !(raw.expectedRevision === null || sha(raw.expectedRevision))) throw invalid();
  const base = {requestId:raw.requestId, expectedRevision:raw.expectedRevision};
  const action = raw.action;
  let decision: Decision;
  if (action === "draft" && record(raw.candidate) && sha(raw.candidate.candidateSha256)) {
    const {version, manifestSha256, candidateSha256} = raw.candidate;
    decision = {...base, action, candidate:{...releaseTarget({version, manifestSha256}), candidateSha256}};
  } else if (action === "verify" && record(raw.evidence) && sha(raw.evidence.goldenSha256) && sha(raw.evidence.outcomeSha256)) {
    const {goldenSha256, outcomeSha256, ...input} = raw.evidence;
    decision = {...base, action, evidence:{...packGoldenInput(input), goldenSha256, outcomeSha256}};
  } else if (action === "review" && sha(raw.policySha256)) {
    decision = {...base, action, policySha256:raw.policySha256};
  } else if (action === "approve" || action === "reject" || action === "publish" || action === "observe" || action === "rollback") {
    decision = {...base, action};
  } else throw invalid();
  if (!isDeepStrictEqual(raw, decision)) throw invalid();
  return decision;
}

// Only the retained project ledger can advance a proposal. The same transition
// rules run when reading historical entries, without consulting live resources.
export function transition(current: Proposal | null, command: Decision, actor: Actor): Proposal {
  if (command.action === "draft") {
    if (!current || current.status === "rejected" || current.status === "rolled_back") return {status:"draft", candidate:command.candidate, author:actor};
  } else if (current) {
    if (current.status === "published") {
      if (command.action === "observe") return current;
      if (command.action === "rollback") return {...current, status:"rolled_back"};
    }
    if (command.action === "reject" && !["rejected","published","rolled_back"].includes(current.status)) {
      return {...current, status:"rejected"};
    }
    if (command.action === "publish" && current.status === "approved") return {...current, status:"published"};
    if (command.action === "verify" && current.status === "draft") {
      const {version, manifestSha256, candidateSha256} = command.evidence;
      if (isDeepStrictEqual(current.candidate, {version, manifestSha256, candidateSha256})) {
        return {...current, status:"verified", evidence:command.evidence};
      }
    }
    if (command.action === "review" && current.status === "verified") {
      return {...current, status:"reviewed", policySha256:command.policySha256};
    }
    if (command.action === "approve" && current.status === "reviewed") return {...current, status:"approved"};
  }
  throw new BusinessReportDecisionError("pack_transition", "Действие недоступно на текущем этапе согласования.", 409);
}

export function journalData(projectId: string, decision: Decision, actor: Actor, health:Health | undefined, decidedAt:string | undefined) {
  const monitored = decision.action === "publish" || decision.action === "observe";
  if (monitored !== (health !== undefined) || (decision.action === "publish" && health !== "current")) throw invalidJournal();
  // Retain the pre-publication approval ledger. Only its five original
  // actions may lack a timestamp, and only before the first timed event.
  if (!decidedAt && (monitored || decision.action === "rollback")) throw invalidJournal();
  const revision = decidedAt
    ? digest(["internal-report.decision.v2", projectId, decision, actor.identity, actor.key, decidedAt, health ?? null])
    : digest(["internal-report.decision.v1", projectId, decision, actor.identity, actor.key]);
  return {projectId, packId:"internal-report", decision, actor, revision, ...(decidedAt ? {decidedAt} : {}), ...(health ? {health} : {})};
}

// The overview uses this only to invalidate an earlier display. It is
// never an approval, a reason to open the file or a substitute for the ledger.
export function lastPackEventId(db:SyncDatabase, project:string) {
  const row = db.prepare(`SELECT id FROM events WHERE project_id=?
    AND type IN ('${PACK_DECISION}', 'process.pack.activated') ORDER BY id DESC LIMIT 1`).get(project);
  const id = row ? Number(row.id) : 0;
  return Number.isSafeInteger(id) && id>=0 ? id : undefined;
}

export function readJournal(db: SyncDatabase, project: string): Journal {
  const journal: Journal = {current:null, latest:null, requests:new Map(), publication:null};
  const rows = db.prepare(`SELECT id, data_json, created_at, run_id, stage_id, node_id FROM events
    WHERE project_id = ? AND type = '${PACK_DECISION}' ORDER BY id`).iterate(project);
  let timed = false;
  for (const row of rows) {
    try {
      const data = parseStrictJsonText(String(row.data_json));
      if (!record(data) || !record(data.actor) || !sha(data.actor.key)
        || (data.actor.identity !== "local" && data.actor.identity !== "oidc")
        || row.run_id !== null || row.stage_id !== null || row.node_id !== null
        || !Number.isSafeInteger(Number(row.id)) || Number(row.id) <= (journal.latest?.id ?? 0)
        || typeof row.created_at !== "string" || !Number.isFinite(Date.parse(row.created_at))) throw invalidJournal();
      const actor = {identity:data.actor.identity, key:data.actor.key} satisfies Actor;
      const decision = readDecision(data.decision);
      const health = data.health;
      if (health !== undefined && health !== "current" && health !== "changed" && health !== "file_unavailable") throw invalidJournal();
      const decidedAt = data.decidedAt;
      if (decidedAt !== undefined) {
        if (decidedAt !== row.created_at || new Date(row.created_at).toISOString() !== decidedAt) throw invalidJournal();
        timed = true;
      } else if (timed) throw invalidJournal();
      const {revision} = journalData(project, decision, actor, health, decidedAt);
      if (data.projectId !== project || data.packId !== "internal-report" || data.revision !== revision
        || decision.expectedRevision !== (journal.latest?.revision ?? null) || journal.requests.has(decision.requestId)) throw invalidJournal();
      journal.current = transition(journal.current, decision, actor);
      journal.latest = {decision, actor, revision, id:Number(row.id), createdAt:row.created_at, ...(health ? {health} : {})};
      if (decision.action === "publish") {
        journal.publication = {revision, publishedAt:row.created_at, lastCheckedAt:row.created_at, health:"current", observations:0};
      } else if (decision.action === "observe") {
        if (!journal.publication || !health) throw invalidJournal();
        journal.publication = {...journal.publication, lastCheckedAt:row.created_at, health, observations:journal.publication.observations + 1};
      } else if (decision.action === "rollback") journal.publication = null;
      journal.requests.set(decision.requestId, journal.latest);
    } catch { throw invalidJournal(); }
  }
  return journal;
}

export function receipt(entry: Entry) {
  return {action:entry.decision.action, revision:entry.revision, createdAt:entry.createdAt, ...(entry.health ? {health:entry.health} : {})};
}

export function describeJournal({current, latest, requests, publication}: Journal) {
  const evidence = current?.evidence;
  return {
    status:current?.status ?? "empty", revision:latest?.revision ?? null, publication,
    candidate:current?.candidate ?? null, policySha256:current?.policySha256 ?? null,
    goldenSha256:evidence?.goldenSha256 ?? null, outcomeSha256:evidence?.outcomeSha256 ?? null,
    total:requests.size, recent:Array.from(requests.values()).slice(-20).map(receipt).reverse(),
  };
}
