import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sha } from "./lib/report-comparison-cases.js";
import { contextMetrics } from "./lib/worker-context-metrics.js";
import { replayContextWithSchedule } from "./lib/worker-context-replay.js";

export async function summarizeContext(args: readonly string[]) {
  const { replay, schedule } = await replayContextWithSchedule(args);
  return {
    format: "agat.worker-context-summary.v1", scope: "open-synthetic-local",
    recordingSha256: replay.recordingSha256, replaySha256: sha(JSON.stringify(replay)),
    metadata: replay.metadata, positions: replay.results.length, calls: replay.calls, reads: replay.reads,
    primary: "all-three-exact-per-question", latency: "measured-turn-sum-nearest-rank",
    groups: contextMetrics(replay.results, schedule), humanDecision: null,
  };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await summarizeContext(process.argv.slice(2))));
  } catch {
    console.error("Cannot validate the local comparison. Check the recording, independent digest and implementation.");
    process.exitCode = 1;
  }
}
