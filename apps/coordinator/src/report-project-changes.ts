import type { AgatStore } from "./database.js";
import { PACK_DECISION, readJournal } from "./process-pack-journal.js";
import { getInternalReportPack } from "./process-packs.js";
import { PRODUCT_USAGE_LIMITS, productUsageTimestamp } from "./product-usage.js";
import type { ReportProjectChanges, UsageWindow } from "./product-usage-contract.js";
import { usageSavepoint } from "./product-usage-savepoint.js";
import { parseStrictJsonText } from "./strict-json.js";

type Period = Pick<UsageWindow, "projectId" | "from" | "to">;
const included = (period: Period, at: string) => period.from <= at && at < period.to;

// Match the partial index predicate literally. SQLite cannot infer it
// from the narrower activation condition alone.
export const REPORT_SWITCH_QUERY = `SELECT created_at, run_id, stage_id, node_id, data_json FROM events
  WHERE project_id=? AND type IN ('${PACK_DECISION}', 'process.pack.activated')
    AND type='process.pack.activated' ORDER BY id LIMIT ?`;

// A retry that selects the already active version generates no event. Read
// the whole retained chain in commit order, including links outside the
// period, to check that its tail still agrees with the project pointer.
function switches(store: AgatStore, period: Period): ReportProjectChanges["switches"] {
  const {projectId} = period;
  const {history, activeInstallation} = store.getProcessPackState("internal-report", projectId);
  const rows = store.db.prepare(REPORT_SWITCH_QUERY).iterate(projectId, PRODUCT_USAGE_LIMITS.events + 1);
  const counts = new Map<string, {fromVersion:number; toVersion:number; count:number}>();
  let previous: number | undefined;
  let total = 0;
  for (const row of rows) {
    if (++total > PRODUCT_USAGE_LIMITS.events || !productUsageTimestamp(row.created_at)
      || row.run_id !== null || row.stage_id !== null || row.node_id !== null) return null;
    const data = parseStrictJsonText(String(row.data_json)) as Record<string, unknown>;
    const from = history.find(h => h.installation.version === data.fromVersion)?.installation;
    const to = history.find(h => h.installation.version === data.toVersion)?.installation;
    if (!from || !to || from.version === to.version || data.projectId !== projectId || data.packId !== "internal-report"
      || data.fromManifestSha256 !== from.manifestSha256 || data.toManifestSha256 !== to.manifestSha256
      || data.processId !== to.processId || (previous !== undefined && previous !== from.version)) return null;
    previous = to.version;
    if (!included(period, row.created_at)) continue;
    const key = from.version + "/" + to.version;
    const item = counts.get(key) ?? {fromVersion:from.version, toVersion:to.version, count:0};
    item.count++;
    counts.set(key, item);
  }
  if (previous !== undefined && previous !== activeInstallation?.version) return null;
  return [...counts.values()].sort((a,b) => a.fromVersion-b.fromVersion || a.toVersion-b.toVersion);
}

// A withdrawal refers to the published candidate even when the active
// installation has changed. Use the validated decision ledger, never the
// current default version or an assignment inferred from a pilot cohort.
function withdrawals(store: AgatStore, period: Period): ReportProjectChanges["withdrawals"] {
  const {projectId} = period;
  if (store.db.prepare(`SELECT id FROM events WHERE project_id=? AND type='${PACK_DECISION}'
    ORDER BY id LIMIT 1 OFFSET ?`).get(projectId, PRODUCT_USAGE_LIMITS.events)) return null;
  const counts = new Map<number, number>();
  let candidate: {version:number; manifestSha256:string} | undefined;
  for (const {decision, createdAt} of readJournal(store.db, projectId).requests.values()) {
    if (decision.action === "draft") candidate = decision.candidate;
    if (decision.action !== "rollback" || !included(period, createdAt)) continue;
    if (!candidate || candidate.manifestSha256 !== getInternalReportPack(candidate.version).manifestSha256) return null;
    counts.set(candidate.version, (counts.get(candidate.version) ?? 0) + 1);
  }
  return [...counts].map(([version,count]) => ({version,count})).sort((a,b) => a.version-b.version);
}

export function reportProjectChanges(store: AgatStore, period: Period): ReportProjectChanges {
  return {
    switches: usageSavepoint(store.db, () => switches(store, period)),
    withdrawals: usageSavepoint(store.db, () => withdrawals(store, period)),
  };
}
