import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { studyCode } from "../apps/coordinator/test/report-study-runtime.js";
import { models, study } from "./lib/report-profile-study.js";
import { sha } from "./lib/report-comparison-cases.js";
import { draftByteLimit } from "./lib/report-repair-case.js";
import { newJournal, sourceCases } from "./lib/report-repair-journal.js";
import { localComparisons, localVersion } from "./lib/report-repair-local.js";
import { repairLimits } from "./lib/report-repair-trial.js";

// Record the implementation actually used, including the contract, extraction
// and numeric checks in the original study fingerprint.
export function repairCode() {
  const files = [
    "./run-report-repair.ts", "./lib/report-repair-case.ts", "./lib/report-repair-local.ts", "./lib/offline-ollama.ts",
    "./lib/report-repair-trial.ts", "./lib/report-repair-journal.ts", "./lib/report-study-log.ts",
    "./lib/report-study-trial.ts", "./lib/report-study-evidence.ts", "./lib/report-trial-checks.ts",
    "../apps/coordinator/test/report-study-runtime.ts", "../apps/coordinator/src/context-limits.ts",
    "../apps/coordinator/src/knowledge-cell-line.ts", "../apps/coordinator/src/stored-text.ts",
    "../apps/coordinator/src/knowledge.ts", "../apps/coordinator/src/knowledge-citations.ts",
    "../apps/coordinator/src/business-report-markdown.ts",
  ];
  return sha(JSON.stringify([studyCode(), ...files.map(name => [name, sha(readFileSync(new URL(name, import.meta.url)))])]));
}

export async function runRepair(args: string[], port: number, progress?: (done: number, calls: number) => void) {
  const [source, sourceHash, codeHash, destination] = args;
  assert.ok(source && sourceHash && codeHash && destination && args.length === 4 && source !== destination, "Invalid recording arguments");
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, "Invalid local port");
  const items = sourceCases(source, sourceHash, codeHash);
  const header = {
    format: "agat.report-repair.v1", scope: "open-synthetic-local", sourceHash, codeHash, implementation: repairCode(),
    schema: study.version, runtime: localVersion, node: process.version, platform: process.platform, arch: process.arch,
    model: models[0], temperature: study.temperature, think: false, draftByteLimit, limits: repairLimits,
    positions: items.length, prompts: sha(JSON.stringify(items.map(item => item.original()))), humanDecision: null,
  };
  const journal = newJournal(destination);
  let calls = 0, completed = 0;
  try {
    journal.append(header);
    const results = localComparisons(items, port, event => {
      journal.append(event);
      if (event.event === "reply") calls++;
    });
    for await (const pair of results) {
      journal.append({ event: "position", id: pair.id, trial: pair.trial, branch: pair.branch,
        calls: pair.calls.length, resultSha256: sha(JSON.stringify(pair)) });
      completed++;
      progress?.(completed, calls);
    }
    // A final model check or the source fingerprint can still fail after the last reply.
    assert.ok(completed === items.length && repairCode() === header.implementation, "Incomplete or changed experiment");
    const contentSha256 = journal.verify();
    journal.append({ event: "complete", positions: completed, calls, contentSha256 });
  } finally {
    journal.close();
  }
  return { positions: completed, calls, sha256: journal.verify() };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const port = process.env.AGAT_TEST_REPORT_OLLAMA_PORT ?? "";
    assert.match(port, /^[1-9]\d{3,4}$/);
    const result = await runRepair(process.argv.slice(2), Number(port), (positions, calls) => {
      console.log(JSON.stringify({ positions, calls }));
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error("Local comparison incomplete. Check the offline runtime, source digests and private filenames. Keep partial records.");
    process.exitCode = 1;
  }
}
