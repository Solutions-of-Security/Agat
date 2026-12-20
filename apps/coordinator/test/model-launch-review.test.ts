import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { launchReviewContent, type LaunchReview } from "../src/model-review-contract.js";
import { setModelPolicy } from "../src/model-transfer-policy.js";
import { programmaticFixture } from "./helpers/programmatic-access.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const prompt = "Check totals against the given table.";
const key = "synthetic-launch-review-value";
const endpoint = "https://provider.invalid/v1";

async function fixture(t: TestContext) {
  const f = await programmaticFixture({modelEndpoint:endpoint});
  t.after(() => f.cleanup());
  const {store} = f;
  // No executor or networked model is needed for the launch handshake.
  store.leaseServerModel = () => null;
  const model = store.modelConnections.create("alpha", {name:"Cloud", provider:"openai-compatible",
    model:"summary", endpoint, apiKey:key, inputMicros:1, outputMicros:2, budgetMicros:100000}, "admin");
  const definition = {name:"Reviewer", role:"Editor", systemPrompt:prompt, model:model.reference};
  const agent = String(store.createAgent(definition, "alpha").id);
  const publicModelContext = [model.reference + ":1"];
  const request = {name:"Numbers", input:"  Total for March  ", agentIds:[agent], publicModelContext, approvalRequired:false};
  const token = f.token("operator");
  const post = (path:string, data:unknown, credential=token) => f.api(credential, path, "POST", data);
  const state = () => ({
    runs:store.db.prepare("SELECT id FROM runs WHERE project_id='alpha' ORDER BY id").all(),
    approvals:store.db.prepare("SELECT run_id FROM model_approvals WHERE project_id='alpha'").all(),
    instances:store.db.prepare("SELECT id FROM process_instances ORDER BY id").all(),
    calls:store.modelConnections.summary("alpha").calls,
  });
  async function preview(path:string, data:unknown) {
    const before = state();
    const response = await post(path+"/model-review", data);
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0,200));
    assert.equal(response.headers.get("content-location"), "/api/v1"+path+"/model-review");
    assert.equal(response.headers.get("x-agat-project-id"), "alpha");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(!text.includes(key) && !text.includes(token));
    const body = JSON.parse(text) as LaunchReview;
    assert.equal(body.projectId, "alpha");
    assert.equal(body.requestSha256, digest(JSON.stringify(data)));
    assert.equal(body.reviewSha256, digest(launchReviewContent(body)));
    assert.equal(body.policyRevision, 0);
    assert.deepEqual(state(), before);
    return body;
  }
  // Isolate a change of the effective instruction from a connection revision.
  // The production authoring path uses the prompt registry and its eval gate.
  const changePrompt = (content:string) => {
    const row = store.db.prepare("SELECT id FROM prompt_registry WHERE project_id='alpha' AND agent_id=?").get(agent);
    assert.ok(row);
    store.createPromptVersion(String(row.id), {content}, "alpha");
    store.db.prepare("UPDATE prompt_registry SET active_version=2 WHERE id=?").run(String(row.id));
  };
  return {...f, agent, definition, publicModelContext, request, post, state, preview, changePrompt};
}

test("a chain preview binds all sources to the initiating project, actor and ordered request", async t => {
  const f = await fixture(t);
  const {request, agent, post, token, store, definition, state} = f;
  const second = String(store.createAgent({...definition, name:"Finisher", systemPrompt:"Write a summary."}, "alpha").id);
  request.agentIds.push(second);
  const start = state();
  const body = await f.preview("/runs", request);
  assert.equal(body.processId, null);
  assert.equal(body.version, null);
  assert.equal(body.input, "Total for March");
  assert.deepEqual(body.recipients.map(r => [r.agentId,r.agentName,r.systemPrompt,r.reference,r.endpoint,r.model]), [
    [agent,"Reviewer",prompt,request.publicModelContext[0],endpoint,"summary"],
    [second,"Finisher","Write a summary.",request.publicModelContext[0],endpoint,"summary"],
  ]);
  assert.equal((await post("/runs/model-review", {...request, resultDestination:"unknown"})).status,400);
  const confirmed = {request, modelReviewSha256:body.reviewSha256};
  for (const change of [{input:"A different task"}, {agentIds:[second,agent]}, {agentIds:[agent]},
    {name:"Other name"}, {priority:90}, {approvalRequired:true}]) {
    assert.equal((await post("/runs", {...confirmed, request:{...request,...change}})).status, 409);
  }
  assert.equal((await post("/runs", confirmed, token("operator", {sub:"second"}))).status, 409);
  for (const invalid of [{request}, {...confirmed, name:"extra"}, {...confirmed, modelReviewSha256:""},
    {...confirmed, request:confirmed}, {modelReviewSha256:body.reviewSha256}]) {
    assert.equal((await post("/runs", invalid)).status, 400);
  }
  assert.equal((await post("/runs/model-review", confirmed)).status, 400);
  assert.deepEqual(state(), start);
  const result = await post("/runs", confirmed);
  assert.equal(result.status, 201, await result.text());
  assert.equal(state().runs.length, start.runs.length+1);
  assert.equal(state().approvals.length, start.approvals.length+1);
  assert.deepEqual(state().calls, []);
  const approval = String(store.db.prepare("SELECT targets_json FROM model_approvals WHERE project_id='alpha'").get()?.targets_json);
  assert.ok(!approval.includes(body.input) && !approval.includes(prompt) && !approval.includes(key));
});

test("prompt edits without a connection change and policy changes invalidate a launch", async t => {
  const f = await fixture(t);
  const {store, request, post, state} = f;
  const start = state();
  const before = await f.preview("/runs", request);
  f.changePrompt("Revised instruction.");
  assert.equal((await post("/runs", {request, modelReviewSha256:before.reviewSha256})).status, 409);
  const revised = await f.preview("/runs", request);
  assert.equal(revised.recipients[0]?.systemPrompt, "Revised instruction.");
  assert.notEqual(revised.reviewSha256, before.reviewSha256);
  setModelPolicy(store, "alpha", "admin", {enabled:false, revision:0});
  assert.notEqual((await post("/runs/model-review", request)).status, 200);
  setModelPolicy(store, "alpha", "admin", {enabled:true, revision:1});
  assert.equal((await post("/runs", {request, modelReviewSha256:revised.reviewSha256})).status, 409);
  assert.deepEqual(state(), start);
});

test("launch preview requires execute access and refuses protected data without echoing content", async t => {
  const f = await fixture(t);
  const {api, token, post, state, request} = f;
  const start = state();
  const path = "/runs/model-review";
  assert.equal((await api(null, path, "POST", request)).status, 401);
  for (const role of ["viewer","auditor"] as const) assert.equal((await post(path, request, token(role))).status, 403);
  assert.equal((await api(token("operator"), path, "POST", request, "beta")).status, 403);
  for (const input of [key,"person@example.com"]) {
    const denied = await post(path, {...request,input});
    assert.equal(denied.status, 409);
    assert.ok(!(await denied.text()).includes(input));
  }
  f.changePrompt("Quoted "+key);
  const denied = await post(path, request);
  assert.equal(denied.status, 409);
  assert.ok(!(await denied.text()).includes(key));
  assert.deepEqual(state(), start);
});

test("process preview uses the published graph and parsed file and commits only that version", async t => {
  const f = await fixture(t);
  const {store, agent, post, state, publicModelContext} = f;
  const position = {x:0,y:0};
  const graph = {
    nodes:[
      {id:"start",type:"start" as const,name:"Start",position,config:{}},
      {id:"check",type:"agent" as const,name:"Check",position,config:{agentId:agent}},
      {id:"end",type:"end" as const,name:"End",position,config:{}},
    ],
    edges:[{id:"a",source:"start",target:"check",branch:"default" as const},
      {id:"b",source:"check",target:"end",branch:"default" as const}],
  };
  const id = String(store.createProcess({name:"Read totals",graph},"alpha").id);
  store.publishProcess(id, "alpha");
  const path = "/processes/"+id+"/start";
  const file = {name:"march.txt",contentBase64:Buffer.from("Total is 40").toString("base64")};
  const request = {version:1, input:"Read", files:[file], publicModelContext};
  const start = state();
  assert.equal((await post(path+"/model-review", {...request,version:undefined})).status, 400);
  for (const change of [{startNodeId:"missing"}, {startMode:"invalid"}, {inputIsPublic:true},
    {resultDestination:"invalid"}, {resultDestination:"artifacts",artifactPath:"../unknown"}]) {
    const result = await post(path+"/model-review", {...request,...change});
    assert.equal(result.status,400,JSON.stringify(change));
  }
  const body = await f.preview(path, request);
  assert.equal(body.processId, id);
  assert.equal(body.version, 1);
  assert.equal(body.recipients[0]?.agentId, agent);
  assert.match(body.input, /Total is 40/);
  const modelReviewSha256 = body.reviewSha256;
  const files = [{...file,contentBase64:Buffer.from("Total is 41").toString("base64")}];
  assert.equal((await post(path, {request:{...request,files}, modelReviewSha256})).status, 409);
  f.changePrompt("Recheck totals.");
  assert.equal((await post(path, {request,modelReviewSha256})).status, 409);
  assert.deepEqual(state(), start);
  const revised = await f.preview(path, request);
  const result = await post(path, {request,modelReviewSha256:revised.reviewSha256});
  assert.equal(result.status, 201, await result.text());
  assert.equal(state().instances.length, start.instances.length+1);
  assert.equal(state().runs.length, start.runs.length+1);
  assert.deepEqual(state().calls, []);
});

test("a start form preview canonicalizes answers and cannot be reused for another process", async t => {
  const {store,agent,publicModelContext,preview,state,post} = await fixture(t);
  const position = {x:0,y:0};
  const graph: import("../src/types.js").ProcessGraph = {
    nodes:[
      {id:"start",type:"start",name:"Start",position,config:{inputForm:{
        title:"Details",description:"Answer both fields",fields:[
          {id:"label",type:"text",label:"Label",required:true},
          {id:"count",type:"number",label:"Count",required:true},
        ]}}},
      {id:"writer",type:"agent",name:"Draft",position,config:{agentId:agent}},
      {id:"end",type:"end",name:"End",position,config:{}},
    ],
    edges:[{id:"a",source:"start",target:"writer",branch:"default"},
      {id:"b",source:"writer",target:"end",branch:"default"}],
  };
  const create = (name:string) => {
    const processId = String(store.createProcess({name,graph},"alpha").id);
    store.publishProcess(processId,"alpha");
    return "/processes/"+processId+"/start";
  };
  const path = create("First"), other = create("Other");
  const request = {version:1, input:'{ "count": 40, "label": "March" }', publicModelContext};
  const before = state();
  const body = await preview(path,request);
  assert.deepEqual(JSON.parse(body.input),{label:"March",count:40});
  assert.notEqual(body.input,request.input);
  const confirmed = {request, modelReviewSha256:body.reviewSha256};
  const id = path.split("/")[2]!;
  assert.throws(() => store.atomic(() => {
    try {
      store.startProcess(id, request, "alpha", undefined, undefined, undefined,
        {actor:"other", requestSha256:body.requestSha256, reviewSha256:body.reviewSha256});
    } catch { /* catching inside a larger operation must not commit a partial launch */ }
  }), /Данные запуска изменились/);
  assert.deepEqual(state(),before);
  assert.equal((await post(other,confirmed)).status,409);
  assert.equal((await post(path,{...confirmed,request:{...request,input:body.input}})).status,409);
  assert.deepEqual(state(),before);
  assert.equal((await post(path,confirmed)).status,201);
});

test("the whole system and task message pair is checked before returning a preview", async t => {
  const f = await fixture(t);
  f.changePrompt("Contact +7 900");
  const before = f.state();
  const response = await f.post("/runs/model-review", {...f.request, input:"123 45 67"});
  assert.equal(response.status,409);
  assert.doesNotMatch(await response.text(),/900|123 45 67/);
  assert.deepEqual(f.state(),before);
});
