import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "@temporalio/worker";

const root = fileURLToPath(new URL("../", import.meta.url));
const directory = path.resolve(process.argv[2] ?? "");
const bind = process.argv[3] === "--bind-evidence";
assert.equal(process.argv.length, bind ? 4 : 3, "Pass one evidence directory and optionally --bind-evidence");
assert.ok(directory.startsWith(path.join(root, "docs") + path.sep));
const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const planBytes = fs.readFileSync(path.join(directory, "plan.json"));
const plan = JSON.parse(planBytes.toString());
assert.ok([1, 2, 3, 4, 5].map(version => `agat.temporal.real-rag-plan.v${version}`).includes(plan.schema));
const launcherBytes = fs.readFileSync(path.join(directory, "launcher.json"));
const launcher = JSON.parse(launcherBytes.toString());
assert.equal(launcher.status, "pass"); assert.equal(launcher.planSha256, sha(planBytes));
// Replay the same bytes we measured for both histories. A concurrent
// rebuild must not change the code after the digest check.
const bundle = fs.readFileSync(path.join(root, "apps/temporal-worker/dist/workflow-bundle.js"));
const workflowBundle = { code: bundle.toString("utf8") };
assert.ok(Buffer.from(workflowBundle.code).equals(bundle), "Invalid workflow bundle encoding");
const bundleSha = sha(bundle);
const results = [];
for (const transport of ["isolated", "session"]) {
  const bytes = fs.readFileSync(path.join(directory, `${transport}.json`));
  assert.equal(sha(bytes), launcher.phaseSha256[`${transport}.json`]);
  const phase = JSON.parse(bytes.toString());
  assert.equal(phase.status, "pass"); assert.equal(phase.planSha256, sha(planBytes));
  assert.equal(phase.workflowBundleSha256, bundleSha);
  assert.equal(phase.transport, transport);
  assert.ok(typeof phase.workflowId === "string" && phase.workflowId);
  // Match Python's whitespace set as well as JavaScript's byte-order mark.
  if (bind) assert.ok(typeof phase.workflowRunId === "string" && /[^\s\u001c-\u001f\u0085]/u.test(phase.workflowRunId));
  const historyEvents = phase.history.events.length;
  await Worker.runReplayHistory({ workflowBundle, replayName: `real-rag-${transport}` }, phase.history, phase.workflowId);
  results.push({ transport, workflowId: phase.workflowId, historyEvents, status: "pass",
    ...(bind ? { workflowRunId: phase.workflowRunId, phaseSha256: sha(bytes) } : {}) });
}
console.log(JSON.stringify({ schema: bind ? "agat.temporal.real-rag-native-replay.v2" : "agat.temporal.real-rag-native-replay.v1",
  planSha256: sha(planBytes), ...(bind ? { launcherSha256: sha(launcherBytes) } : {}),
  workflowBundleSha256: bundleSha, status: "pass", phases: results }));
