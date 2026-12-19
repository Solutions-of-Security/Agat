import { isDeepStrictEqual } from "node:util";
import { ADMIN_ROLES, APPROVE_ROLES, DESIGN_ROLES, READ_ROLES, hasAllowedRole } from "./access-policy.js";
import { selectProject, type AuthContext } from "./auth.js";
import { BusinessReportDecisionError } from "./business-report-decisions.js";
import type { AgatStore } from "./database.js";
import {
  PACK_DECISION, describeJournal, digest, invalidJournal, journalData, readDecision, readJournal, receipt, transition,
  type Actor, type Decision, type Health, type Proposal, type ReleaseAction,
} from "./process-pack-journal.js";
import { holdPackDefinition } from "./process-pack-definition.js";
import { ProcessPackHistoryError } from "./process-pack-history.js";
import { preparePackFile } from "./process-pack-outcome.js";
import type { ReleasePreview } from "./process-pack-release.js";
import type { ScenarioPreflightContext } from "./scenario-preflight.js";

export type ReleaseActor = AuthContext & {projectId:string};
export const decisionReaders = [...DESIGN_ROLES, ...APPROVE_ROLES, "auditor"] as const;
export const decisionRoles = (action:ReleaseAction) =>
  action === "draft" || action === "verify" ? DESIGN_ROLES :
    action === "publish" || action === "rollback" ? ADMIN_ROLES : APPROVE_ROLES;
const denied = () => new BusinessReportDecisionError("pack_role", "Недостаточно прав для согласования выпуска.", 403);
const conflict = () => new BusinessReportDecisionError("pack_revision", "Согласование изменилось. Обновите историю выпуска.", 409);
const outdated = () => new BusinessReportDecisionError("pack_stale", "Основания изменились. Проверьте версию, эксперименты и отчёт заново.", 409);

function identity(auth: ReleaseActor, action: ReleaseAction): Actor {
  const roles = decisionRoles(action);
  if (!hasAllowedRole(auth.roles, roles) || typeof auth.subject !== "string" || !auth.subject.trim()
    || auth.principalKind === "service" || ((!auth.local || auth.credentialId) && auth.principalKind !== "user")) throw denied();
  const identity = auth.local ? "local" as const : "oidc" as const;
  return {identity, key:digest(["report.author.v1", auth.projectId, identity, auth.subject])};
}

export function packDecisions(store: AgatStore, auth: ReleaseActor, context?: ScenarioPreflightContext) {
  const project = selectProject(auth, auth.projectId);
  if (!hasAllowedRole(auth.roles, decisionReaders)) throw denied();
  return store.packDecisionRead(() => {
    const journal = readJournal(store.db, project);
    const state = describeJournal(journal);
    if (!journal.current || state.status === "rejected" || state.status === "rolled_back") return {state, review:null};
    try {
      const preview = checkProposal(store, project, journal.current, null, context);
      const outcome = preview.outcome;
      return {state, review:{policy:preview.policy, policySha256:preview.policySha256,
        blockers:preview.blockers, runId:outcome?.status === "recorded" ? outcome.runId : null,
        artifactId:outcome?.status === "recorded" ? outcome.artifactId : null}};
    } catch (error) {
      if (!(error instanceof BusinessReportDecisionError || error instanceof ProcessPackHistoryError)) throw error;
      return {state, review:null};
    }
  });
}

// A project profile must not occupy the example's single review slot.
function requireExample(preview: ReleasePreview) {
  const {policy} = preview;
  if (preview.version !== 1 || policy.scope !== "example" || policy.requiresProfileQualification
    || policy.requiresIndependentReview || policy.protectedCollections !== 0) throw outdated();
}

// Derive every gate from coordinator state. The request supplies the exact
// digests the caller saw, never a pass/fail flag or a claimed identity.
function checkProposal(store: AgatStore, project: string, proposal: Proposal, actor: Actor | null,
  context?: ScenarioPreflightContext) {
  const {version, manifestSha256, candidateSha256} = proposal.candidate;
  const expected = proposal.evidence;
  if (!expected) {
    const draft = store.previewPackRelease({version, manifestSha256}, project, context);
    requireExample(draft);
    if (candidateSha256 !== draft.candidateSha256 || draft.blockers.some(b =>
      b !== "scenario_unverified" && b !== "example_outcome")) throw outdated();
    return draft;
  }
  const {preview, goldenSha256} = store.evaluatePackRelease({
    version, manifestSha256, candidateSha256, experiments: expected.experiments,
  }, project, context);
  if (preview.blockers.length || preview.candidateSha256 !== candidateSha256
    || !preview.policy.controls || !preview.policySha256 || (proposal.policySha256 && proposal.policySha256 !== preview.policySha256)
    || !goldenSha256 || expected.goldenSha256 !== goldenSha256
    || preview.outcome?.status !== "recorded" || preview.outcome.outcomeSha256 !== expected.outcomeSha256) throw outdated();
  if (preview.policy.requiresIndependentReview && proposal.status === "approved" &&
    (actor?.identity !== "oidc" || proposal.author.identity !== "oidc" || proposal.author.key === actor.key)) throw denied();
  // Live project profiles have a distinct qualification gate. No decision
  // in this example workflow can qualify them, even with a second actor.
  requireExample(preview);
  return preview;
}

// An activation does not update the project row. Lock its actual pointer
// and the teaching resources too. Under REPEATABLE READ a change since
// the snapshot will abort this transaction even if the lock is now free.
function holdInstalledExample(store: AgatStore, project: string, current: Proposal) {
  const db = store.db;
  if (db.dialect !== "postgresql") return;
  if (!db.prepare("SELECT pack_id FROM process_pack_installations WHERE project_id=? AND pack_id=? FOR SHARE SKIP LOCKED")
    .get(project, "internal-report")) throw outdated();
  const entry = store.getProcessPackState("internal-report", project).history.find(h => h.manifest.version === current.candidate.version);
  if (!entry || entry.manifest.version !== 1 || !holdPackDefinition(db, project, entry)) throw outdated();
  const [collection] = entry.installation.knowledgeCollectionIds;
  const locked = db.prepare(`SELECT d.id FROM knowledge_collections c JOIN knowledge_documents d ON d.collection_id = c.id
    WHERE c.project_id=? AND c.id=? ORDER BY d.id LIMIT 3 FOR SHARE OF c,d SKIP LOCKED`).all(project,collection!);
  if (locked.length !== 2) throw outdated();
  if (current.evidence) {
    // Every completed review refreshes its parent experiment in the
    // same transaction. A later score (even the same value) must conflict.
    const ids = Object.values(current.evidence.experiments).sort();
    const rows = db.prepare(`SELECT id FROM eval_experiments WHERE project_id = ? AND id IN (?,?,?)
      ORDER BY id FOR SHARE SKIP LOCKED`).all(project, ...ids);
    if (rows.length !== ids.length) throw outdated();
  }
}

type Probe = {outcomeSha256:string; available:ReturnType<typeof preparePackFile>};

function liveOutcome(store: AgatStore, project: string, proposal: Proposal, context?: ScenarioPreflightContext) {
  try {
    const {outcome} = checkProposal(store, project, proposal, null, context);
    return outcome?.status === "recorded" ? outcome : null;
  } catch (error) {
    if (!(error instanceof BusinessReportDecisionError || error instanceof ProcessPackHistoryError)) throw error;
    return null;
  }
}

// Public within the project. Never return the last observation as a live
// result. Recheck the publication, its evidence and its file after a cache fill.
export function publishedPack(store: AgatStore, auth: ReleaseActor, context?: ScenarioPreflightContext) {
  const project = selectProject(auth, auth.projectId);
  if (!hasAllowedRole(auth.roles, READ_ROLES)) throw denied();
  const unpublished = {status:"unpublished" as const, publication:null};
  const changed = {status:"changed" as const, publication:null};
  const before = store.packDecisionRead(() => {
    const {current, publication} = readJournal(store.db, project);
    if (!publication || !current) return null;
    return {revision:publication.revision, outcome:liveOutcome(store, project, current, context)};
  });
  if (!before) return unpublished;
  if (!before.outcome) return changed;
  const available = preparePackFile(store, project, before.outcome);
  return store.packDecisionRead(() => {
    const {current, publication} = readJournal(store.db, project);
    if (!publication || !current) return unpublished;
    if (publication.revision !== before.revision ||
      liveOutcome(store, project, current, context)?.outcomeSha256 !== before.outcome?.outcomeSha256) return changed;
    if (!available?.()) return {status:"file_unavailable" as const, publication:null};
    const {version, manifestSha256} = current.candidate;
    const {revision, publishedAt} = publication;
    return {status:"current" as const, publication:{version, manifestSha256, revision, publishedAt}};
  });
}

function prepareProbe(store: AgatStore, project: string, command: Decision, actor: Actor, context?: ScenarioPreflightContext): Probe | null {
  if (command.action !== "publish" && command.action !== "observe") return null;
  const outcome = store.packDecisionRead(() => {
    const journal = readJournal(store.db, project);
    // Replay and request mismatch checks in record() precede all gates.
    if (journal.requests.has(command.requestId)) return null;
    if (command.expectedRevision !== (journal.latest?.revision ?? null)) throw conflict();
    return liveOutcome(store, project, transition(journal.current, command, actor), context);
  });
  if (!outcome) return null;
  return {outcomeSha256:outcome.outcomeSha256, available:preparePackFile(store, project, outcome)};
}

function record(store: AgatStore, project: string, command: Decision, actor: Actor, probe: Probe | null, context?: ScenarioPreflightContext) {
  const journal = readJournal(store.db, project);
  const earlier = journal.requests.get(command.requestId);
  if (earlier) {
    if (!isDeepStrictEqual(earlier.decision, command) || !isDeepStrictEqual(earlier.actor, actor)) {
      throw new BusinessReportDecisionError("pack_request", "Этот номер запроса уже использован для другого решения.", 409);
    }
    return {replayed:true, receipt:receipt(earlier), state:describeJournal(journal)};
  }
  if (command.expectedRevision !== (journal.latest?.revision ?? null)) throw conflict();
  const proposal = transition(journal.current, command, actor);
  // A PostgreSQL lock without an UPDATE can let a waiter keep a snapshot
  // taken before another coordinator committed. Touch one project row so
  // concurrent snapshots conflict. Fleet configuration and revision stay put.
  if (store.db.dialect === "postgresql") {
    const locked = store.db.prepare("UPDATE projects SET fleet_revision = fleet_revision WHERE id = ? RETURNING id").get(project);
    if (locked?.id !== project) throw denied();
  }
  // Withdrawal and a negative observation must remain possible after drift.
  let health: Health | undefined;
  if (command.action === "observe" && !liveOutcome(store, project, proposal, context)) {
    health = "changed";
  } else if (command.action !== "reject" && command.action !== "rollback") {
    holdInstalledExample(store, project, proposal);
    const {outcome} = checkProposal(store, project, proposal, actor, context);
    if (proposal.evidence && outcome?.status === "recorded" && store.db.dialect === "postgresql") {
      const file = store.db.prepare(`SELECT id FROM artifacts WHERE project_id=? AND run_id=? AND id=?
        AND sha256=? AND storage_state='ready' AND deleted_at IS NULL FOR SHARE SKIP LOCKED`)
        .get(project, outcome.runId, outcome.artifactId, outcome.artifactSha256);
      if (!file) throw outdated();
    }
    if (command.action === "publish" || command.action === "observe") {
      if (!probe || probe.outcomeSha256 !== outcome?.outcomeSha256) throw outdated();
      health = probe.available?.() ? "current" : "file_unavailable";
      if (command.action === "publish" && health !== "current") throw new BusinessReportDecisionError(
        "pack_file", "Файл учебного отчёта недоступен или изменился. Проверьте хранилище.", 503);
    }
  }
  const data = journalData(project, command, actor, health, new Date().toISOString());
  const event = store.recordPlatformEvent(PACK_DECISION, "Обновлено согласование выпуска пакета", data);
  const updated = readJournal(store.db, project);
  if (updated.latest?.id !== event.id || updated.latest.revision !== data.revision) throw invalidJournal();
  return {replayed:false, receipt:receipt(updated.latest), state:describeJournal(updated)};
}

export function decidePackRelease(store: AgatStore, auth: ReleaseActor, raw: unknown, context?: ScenarioPreflightContext) {
  const command = readDecision(raw);
  const project = selectProject(auth, auth.projectId);
  if (auth.projectId !== project) throw denied();
  const actor = identity(auth, command.action);
  const probe = prepareProbe(store, project, command, actor, context);
  const write = () => store.packDecisionWrite(() => record(store, project, command, actor, probe, context));
  // Retry only a definite serialization rollback. In particular, a lost
  // commit acknowledgement is not an invitation to resubmit a new action.
  for (let attempt = 0; ; attempt++) {
    try { return write(); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "40001")) throw error;
      if (attempt) throw conflict();
    }
  }
}
