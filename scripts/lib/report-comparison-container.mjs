// This script runs inside the offline n8n container. The application tree,
// expected outcomes, trial history and host settings are not mounted.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdirSync, writeFileSync} from "node:fs";
import {createInterface} from "node:readline";
import {performance} from "node:perf_hooks";
import {createHash} from "node:crypto";

const lines = createInterface({input: process.stdin, crlfDelay: Infinity})[Symbol.asyncIterator]();
const first = await lines.next();
if (first.done) throw new Error("Missing workflow");
const {workflow, directory, csv, timeoutMs} = JSON.parse(first.value);
const call = args => spawnSync("n8n", args, {encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL"});
const hash = text => createHash("sha256").update(text).digest("hex");
const send = data => process.stdout.write(JSON.stringify(data) + "\n");
mkdirSync(directory, {recursive: true});
writeFileSync(directory + "/source.csv", csv);
writeFileSync("comparison.json", JSON.stringify(workflow));
const version = call(["--version"]);
const imported = call(["import:workflow", "--input=comparison.json"]);
if (version.status !== 0 || imported.status !== 0) throw new Error("Cannot prepare n8n");
send({version: version.stdout.trim(), workflow: hash(JSON.stringify(workflow)), source: hash(csv)});

function readReply(stdout, request) {
  // The CLI can prefix its JSON with startup messages. Never forward raw
  // execution data or settings to the host, even in an error message.
  const result = parseWorkflowOutput(stdout);
  assert.ok(result.mode === "cli" && result.status === "success" && result.finished === true);
  const {lastNodeExecuted, runData} = result.data.resultData;
  assert.equal(lastNodeExecuted, "Answer");
  assert.deepEqual(Object.keys(runData).sort(), workflow.nodes.map(n => n.name).sort());
  for (const executions of Object.values(runData)) {
    assert.ok(executions.length === 1 && executions[0].executionStatus === "success");
  }
  const items = name => runData[name][0].data.main[0];
  const one = name => {
    assert.equal(items(name).length, 1);
    return items(name)[0].json;
  };
  assert.deepEqual(one("Question").request, JSON.parse(request));
  // The exercise is a fixed, literal three-column CSV without quoted
  // commas. Check the parsed input, including the order of all data rows.
  const values = items("Values").map(item => item.json);
  for (const row of values) assert.deepEqual(Object.keys(row), ["Отдел", "Месяц", "Заявки"]);
  assert.equal(["Отдел,Месяц,Заявки", ...values.map(row => Object.values(row).join(","))].join("\n") + "\n", csv);
  const runId = one("Index").executionId;
  assert.match(runId, /^[1-9][0-9]*$/);
  const answer = one("Answer");
  return {status: "success", runId, answer};
}

while (true) {
  const item = await lines.next();
  if (item.done) break;
  const {requestId, request} = JSON.parse(item.value);
  writeFileSync(directory + "/request.json", request);
  const start = performance.now();
  const run = call(["execute", "--id=" + workflow.id, "--rawOutput"]);
  const elapsedMs = Math.ceil(performance.now() - start);
  if (run.error?.code === "ETIMEDOUT" || elapsedMs > timeoutMs) {
    send({status:"timeout", requestId, inputSha256:hash(request), elapsedMs, answer:null});
  } else if (run.status !== 0) {
    send({status:"unavailable", requestId, inputSha256:hash(request), elapsedMs, answer:null});
  } else {
    let result;
    try {
      result = readReply(run.stdout, request);
    } catch {
      send({status:"invalid_record", requestId, inputSha256:hash(request), elapsedMs, answer:null});
      break;
    }
    send({...result, requestId, inputSha256:hash(request), elapsedMs});
  }
}
