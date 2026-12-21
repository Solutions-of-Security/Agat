import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { localVersion } from "./lib/offline-ollama.js";
import { sha } from "./lib/report-comparison-cases.js";
import { models } from "./lib/report-profile-study.js";
import { newJournal } from "./lib/report-repair-journal.js";
import { contextSchedule } from "./lib/worker-context-cases.js";
import { localContextComparisons } from "./lib/worker-context-local.js";
import { contextLimits, contextTemperature, type runContextTrial } from "./lib/worker-context-trial.js";

const root = fileURLToPath(new URL("../", import.meta.url));
type Result = Awaited<ReturnType<typeof runContextTrial>>;

// Include the real gateway, DB and Python worker. Keep readers and analyses
// out of the generator fingerprint so they can be audited independently.
export function contextSources() {
  const directory = "apps/coordinator/src";
  return [
    ...readdirSync(join(root, directory), { encoding: "utf8", recursive: true }).filter(name => name.endsWith(".ts"))
      .map(name => directory + "/" + name.split(sep).join("/")),
    "apps/coordinator/test/report-study-runtime.ts", "apps/coordinator/test/report-study-profiles.ts",
    "apps/coordinator/test/report-table-rules.ts", "package.json", "package-lock.json", "apps/coordinator/package.json",
    "scripts/run-worker-context.ts",
    ...["report-comparison-cases.ts", "report-profile-study.ts", "report-trial-checks.ts", "offline-ollama.ts",
      "worker-context-cases.ts", "worker-context-ledger.ts", "worker-context-local.ts", "worker-context-trial.ts",
      "worker_context.py", "worker_context_skills.py", "report-comparison-literals.mjs", "report-comparison-answer.ts",
      "report-study-evidence.ts", "report-study-trial.ts", "report-study-log.ts", "report-repair-case.ts",
      "report-repair-trial.ts", "report-repair-journal.ts"].map(name => "scripts/lib/" + name),
    ...["agat_worker.py", "data_policy.py", "embedding_http.py", "embedding_transport.py", "local_decisions.py",
      "model_budget.py", "telemetry.py", "web_tools.py", "requirements.txt"].map(name => "workers/" + name),
  ].sort();
}

export function contextCode() {
  return sha(JSON.stringify(contextSources().map(name => [name, sha(readFileSync(join(root, name)))])));
}

export function contextReceipt(result: Result) {
  const { ref, trial, arm, position, reads, costs } = result;
  return { event: "position", ref, trial, arm, position, reads, calls: costs.length,
    resultSha256: sha(JSON.stringify(result)) };
}

export async function recordContext(args: string[], port: number,
  progress?: (positions: number, calls: number, reads: number) => void) {
  const [name] = args;
  assert.ok(name && args.length === 1, "Supply one new local journal name");
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, "Invalid local port");
  const implementation = contextCode();
  const schedule = contextSchedule();
  const header = {
    format: "agat.worker-context.v1", scope: "open-synthetic-local", implementation,
    scheduleSha256: sha(JSON.stringify(schedule)), positions: schedule.length, calibration: "R01",
    runtime: localVersion, node: process.version, platform: process.platform, arch: process.arch,
    python: execFileSync("python3", ["-B", "-c", "import platform; print(platform.python_version())"],
      { cwd: root, encoding: "utf8", timeout: 15_000, maxBuffer: 128 }).trim(),
    model: models[0], temperature: contextTemperature, think: false, limits: contextLimits, humanDecision: null,
  };
  const journal = newJournal(name);
  let positions = 0, calls = 0, reads = 0;
  try {
    journal.append(header);
    const series = localContextComparisons(port, event => {
      journal.append(event);
      if (event.event === "reply") calls++;
      if (event.event === "read") reads++;
    });
    for await (const result of series) {
      journal.append(contextReceipt(result));
      positions++;
      progress?.(positions, calls, reads);
    }
    assert.ok(positions === header.positions && calls === positions + reads &&
      contextCode() === implementation, "Incomplete or changed comparison");
    const contentSha256 = journal.verify();
    journal.append({ event: "complete", positions, calls, reads, contentSha256 });
  } finally {
    journal.close();
  }
  return { positions, calls, reads, sha256: journal.verify() };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const port = process.env.AGAT_TEST_REPORT_OLLAMA_PORT ?? "";
    assert.match(port, /^[1-9]\d{3,4}$/);
    const result = await recordContext(process.argv.slice(2), Number(port), (positions, calls, reads) => {
      console.log(JSON.stringify({ positions, calls, reads }));
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error("Context comparison incomplete. Check the offline runtime and journal name. Preserve partial records.");
    process.exitCode = 1;
  }
}
