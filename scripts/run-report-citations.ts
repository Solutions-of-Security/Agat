import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { localVersion, offlineOllama } from "./lib/offline-ollama.js";
import { checkCitationMeasurement, citationLimits, planCitations, type CitationResult }
  from "./lib/report-citation-trial.js";
import { sha } from "./lib/report-comparison-cases.js";
import { models, study } from "./lib/report-profile-study.js";
import { newJournal, readRecording, sourceCases } from "./lib/report-repair-journal.js";
import { studyLogMaxBytes } from "./lib/report-study-log.js";
import { digest, fields } from "./lib/report-trial-checks.js";
import { repairCode } from "./run-report-repair.js";

export function citationCode() {
  const files = [
    "./run-report-citations.ts", "./run-report-repair.ts", "./lib/report-citation-input.ts", "./lib/report-citation-trial.ts",
    "../apps/coordinator/src/knowledge-table-ranking.ts", "../workers/agat_worker.py",
    "../workers/data_policy.py", "../workers/embedding_http.py", "../workers/embedding_transport.py",
    "../workers/local_decisions.py", "../workers/model_budget.py", "../workers/telemetry.py", "../workers/web_tools.py",
  ];
  return sha(JSON.stringify([repairCode(), ...files.map(name => [name, sha(readFileSync(new URL(name, import.meta.url)))])]));
}

export function citationReceipt(pair: CitationResult) {
  const { id, trial, hasHint } = pair;
  return { event: "position", id, trial, hasHint, calls: pair.calls.length, resultSha256: sha(JSON.stringify(pair)) };
}

export async function recordCitations(args: readonly string[], port: number,
  progress?: (positions: number, calls: number) => void) {
  const [source, sourceHash, codeHash, planSha256, name] = args;
  assert.ok(source && sourceHash && codeHash && digest(planSha256) && name && source !== name && args.length === 5,
    "Expected a source, three digests and a new private recording");
  const runtime = offlineOllama(port);
  const implementation = citationCode();
  const plan = planCitations(sourceCases(source, sourceHash, codeHash));
  assert.ok(plan.planSha256 === planSha256, "Changed citation schedule");
  const header = {
    format: "agat.report-citations.v1", scope: "open-synthetic-local", sourceHash, codeHash, planSha256, implementation,
    schema: study.version, runtime: localVersion, node: process.version, platform: process.platform, arch: process.arch,
    python: execFileSync("python3", ["-I", "-B", "-X", "utf8", "-c", "import platform; print(platform.python_version())"],
      { encoding: "utf8", maxBuffer: 128, timeout: 15_000 }).trim(),
    model: models[0], temperature: study.temperature, think: false, limits: citationLimits, humanDecision: null,
  };
  const journal = newJournal(name);
  let positions = 0, calls = 0;
  try {
    journal.append(header);
    const series = plan.run(async ({ id, trial, position, arm, requestSha256, body }) => {
      await runtime.prepare();
      const identity = { id, trial, position, arm, requestSha256 };
      journal.append({ event: "dispatch", ...identity });
      const start = performance.now();
      const { message, ...usage } = await runtime.chat(body, AbortSignal.timeout(citationLimits.timeoutMs));
      const elapsedMs = Math.ceil(performance.now() - start);
      const result = { text: message.content as string, ...usage, elapsedMs };
      try {
        fields(message, ["role", "content"]);
        checkCitationMeasurement(result);
      } catch {
        // Preserve reported counters without the rejected content. These
        // observations are not validated charges or usable trial results.
        journal.append({ event: "rejected", ...identity, ...usage, elapsedMs });
        throw new Error("Rejected local reply or measurement");
      }
      // A second call, scoring or final model verification can still fail.
      journal.append({ event: "reply", ...identity, ...result });
      calls++;
      await runtime.confirm();
      return result;
    });
    for await (const pair of series) {
      journal.append(citationReceipt(pair));
      positions++;
      progress?.(positions, calls);
    }
    assert.ok(positions === citationLimits.positions && calls === citationLimits.generations &&
      citationCode() === implementation, "Changed or incomplete comparison");
    readRecording(source, sourceHash, studyLogMaxBytes);
    const contentSha256 = journal.verify();
    journal.append({ event: "complete", positions, calls, contentSha256 });
  } finally {
    journal.close();
  }
  return { positions, calls, sha256: journal.verify() };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const port = process.env.AGAT_TEST_REPORT_OLLAMA_PORT ?? "";
    assert.match(port, /^[1-9]\d{3,4}$/);
    const outcome = await recordCitations(process.argv.slice(2), Number(port),
      (positions, calls) => console.log(JSON.stringify({ positions, calls })));
    console.log(JSON.stringify(outcome));
  } catch {
    console.error("Citation comparison incomplete. Check the local runtime, digests and journal names. Preserve partial data.");
    process.exitCode = 1;
  }
}
