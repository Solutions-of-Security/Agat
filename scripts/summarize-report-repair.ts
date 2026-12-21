import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { summarizeRepair } from "./lib/report-repair-summary.js";

export async function reportSummary(args: readonly string[]) {
  return JSON.stringify(await summarizeRepair(args), null, 2);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await reportSummary(process.argv.slice(2)));
  } catch {
    console.error("Cannot verify the complete comparison. Check the local recordings, digests and code revision.");
    process.exitCode = 1;
  }
}
