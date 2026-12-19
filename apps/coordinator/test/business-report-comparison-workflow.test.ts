import assert from "node:assert/strict";
import {test} from "node:test";
import {args, bounded, driver, localEndpoint, readObservation, setup, workflowHash} from "../../../scripts/lib/report-comparison-n8n.js";
import {parseExecution, parseWorkflowOutput} from "../../../scripts/lib/report-comparison-literals.mjs";
import {image, inputRoot, workflow} from "../../../scripts/lib/report-comparison-workflow.js";
import {comparisonCases, protocol, requestFor, sha} from "../../../scripts/lib/report-comparison-cases.js";

test("the offline workflow receives only the shared CSV followed by individual requests", () => {
  const {csv, tasks} = comparisonCases();
  assert.deepEqual(JSON.parse(setup(csv)), {workflow, directory: inputRoot, csv, timeoutMs: protocol.timeoutMs});
  assert.match(image, /^n8nio\/n8n@sha256:[0-9a-f]{64}$/);
  assert.equal(workflowHash, "e3a6cf79357bb155148de99ac715db5513ba9010ace507607c0bfc7e5f3f2f71");
  assert.deepEqual(args.slice(args.indexOf(image)), [image, "--input-type=module", "-e", driver]);
  assert.equal(args.filter(a => a.startsWith("--network")).join(), "--network=none");
  assert.ok(args.includes("--pull=never"));
  for (const arg of args.slice(0, args.indexOf(image))) assert.doesNotMatch(arg, /^(--(mount|volume|env-file|publish)|-[vp])/);
  const files = workflow.nodes.filter(n => n.type === "n8n-nodes-base.readWriteFile");
  assert.deepEqual(files.map(n => n.parameters), ["request.json", "source.csv"].map(name =>
    ({operation:"read", fileSelector:inputRoot+"/"+name, options:{}})));
  for (const task of tasks) {
    assert.equal(driver.includes(task.id) || driver.includes(task.table.group), false);
    assert.doesNotMatch(requestFor(task), /"expected"|"cells"|"result"/);
  }
});

test("the CLI reader binds each response once, distinguishes timeouts and rejects malformed execution data", () => {
  const body = requestFor(comparisonCases().tasks[0]!);
  const requestId = "request-1";
  const sample = {requestId, status:"success", runId:"12", inputSha256:sha(body), elapsedMs:2000, answer:{status:"insufficient"}};
  const seen = new Set<string>();
  const read = (value: object, id = requestId) => readObservation(JSON.stringify(value), body, id, seen);
  assert.deepEqual(read(sample), sample);
  assert.throws(() => read(sample));
  for (const change of [{status:"unknown"}, {runId:""}, {runId:"12.5"}, {runId:13}, {elapsedMs:-1},
    {elapsedMs:protocol.timeoutMs + 1}, {inputSha256:sha("different")}]) {
    assert.throws(() => read({...sample, requestId:"next", runId:"13", ...change}, "next"));
  }
  assert.throws(() => read({...sample, requestId:"next"}, "next"));
  assert.throws(() => read({...sample, requestId:"next", runId:"14", answer:undefined}, "next"));
  assert.deepEqual(Array.from(seen), ["12", requestId]);
  for (const status of ["timeout", "unavailable"]) {
    const id = "id-" + status;
    const failure = {requestId:id, inputSha256:sha(body), elapsedMs:protocol.timeoutMs, status, answer:null};
    assert.throws(() => read({...failure, answer:sample.answer}, id));
    assert.throws(() => read({...failure, runId:"17"}, id));
    assert.throws(() => read({...failure, elapsedMs: status === "timeout" ? 0 : protocol.timeoutMs + 1}, id));
    assert.equal(read(failure, id).status, status);
    assert.throws(() => read(failure, id));
    assert.throws(() => read(failure, "other"));
  }
  assert.throws(() => readObservation(JSON.stringify({...sample, requestId:"new", runId:"14"})
    .replace('"elapsedMs":2000', '"elapsedMs":2000.0000000000000001'), body, "new", seen));
  assert.throws(() => readObservation('{"runId":"14",' + JSON.stringify(sample).slice(1), body, requestId, seen));
});

test("the container checks original CLI literals and repeated keys before projecting the final node", () => {
  for (const raw of ['{"result":42,"result":99}', '{"rows":[{"result":42,"resu\\u006ct":99}]}',
    '{"result":99.0000000000000001}', '{"operands":[1.00000000000000001e0,2]}']) {
    assert.throws(() => parseExecution(raw));
  }
  const valid = JSON.stringify({nested:[{note:'"a":9', b:"ok:2", result:1.5}]});
  assert.deepEqual(parseExecution(valid.replace("1.5","150.00e-2")), JSON.parse(valid));
});

test("only a local Docker socket is allowed and a stalled transport ends the series", async () => {
  assert.equal(localEndpoint("unix:///var/run/docker.sock"), "unix:///var/run/docker.sock");
  for (const value of ["", "ssh://host", "tcp://host:2375", "unix://host/run", "unix:///a\nb"]) {
    assert.throws(() => localEndpoint(value));
  }
  assert.equal(await bounded(Promise.resolve(3), 1000), 3);
  await assert.rejects(bounded(new Promise(() => {}), 10), /timed out/);
});

test("a late n8n runner notice is permitted after a complete response and cannot hide another payload", () => {
  const body = '{\n  "result": 1.25\n}';
  const line = 'Registered runner "JS Task Runner" (0123456789ABCDEFg_h-X)';
  const prefix = 'n8n Task Broker ready on 127.0.0.1, port 5679\n[license SDK] Skipping renewal on init: renewOnInit is disabled in config\n';
  for (const text of [body, prefix + body + "\n", prefix + line + "\n" + body,
    prefix + body + "\n" + line + " \n", body + "\r\n" + line + "\r\n"]) {
    assert.deepEqual(parseWorkflowOutput(text), {result:1.25});
  }
  for (const text of ["", line, body + "\n" + line + "\n{}", "[1]\n" + body, '{"broken":\n' + body,
    body + "\f", body + "\uFEFF", body + "\n" + line + "\f", body + "\n" + line + "\uFEFF",
    'n8n Task Broker ready on 127.0.0.1, port 5679{"other":1}\n' + body, prefix + prefix + body,
    '[license SDK] Skipping renewal on init: license cert is not initialized true\n' + body,
    line + "\n" + body + "\n" + line, "null\n" + body, "unexpected\n" + body, body + "\n" + line.slice(0, -2) + ")",
    body + "\n" + line + "\n" + line, body + "\nnoise", body + "\n" + line.replace("JS", "Other"),
    '{"a":0,"a":1}\n' + line, '{"a":1.25000000000000001}\n' + line]) {
    assert.throws(() => parseWorkflowOutput(text));
  }
  assert.throws(() => readObservation(JSON.stringify({requestId:"r", inputSha256:sha("body"), status:"invalid_record"}),
    "body", "r", new Set()), /execution record/);
});
