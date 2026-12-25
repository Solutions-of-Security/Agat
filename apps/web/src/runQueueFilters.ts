import { matchesSearch, searchTerms } from "./searchText";
import type { Run } from "./types";

export type RunQueueTab = "queue" | "active" | "history";
export type RunQueueFilter = {
  tab: RunQueueTab;
  status: "running" | "queued" | null;
  query: string;
};

export const allRuns: RunQueueFilter = { tab: "queue", status: null, query: "" };

export function runFilterFromHash(hash: string): RunQueueFilter {
  const [path, params] = hash.split("?");
  const status = new URLSearchParams(params).get("status");
  if (path === "#runs" && (status === "running" || status === "queued")) {
    return { ...allRuns, tab: "active", status };
  }
  return allRuns;
}

export function filterRuns(runs: Run[], { tab, query, status }: RunQueueFilter) {
  const words = searchTerms(query);
  return runs.filter((run) => {
    if (status && run.status !== status) return false;
    const finished = ["completed", "failed", "cancelled"].includes(run.status);
    if ((tab === "active" && finished) || (tab === "history" && !finished)) return false;
    if (!words.length) return true;
    const text = [run.name, run.id, ...run.stages.map((stage) => stage.agent.name)].join(" ");
    return matchesSearch(text, words);
  });
}
