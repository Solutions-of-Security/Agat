import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import { loadConfig } from "../src/config.js";
import { AgatStore } from "../src/database.js";
import { decidePackRelease, packDecisions, type ReleaseActor } from "../src/process-pack-decisions.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { PACK_DECISION } from "../src/process-pack-journal.js";
import { createCoordinatorServer } from "../src/server.js";
import { decisionFixture } from "./pack-decision-fixture.js";
import { pack, sampleRun, target } from "./pack-golden-fixture.js";

function setup(t: TestContext, persist = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pack-decision-"));
  const db = persist ? path.join(dir,"store.sqlite") : ":memory:";
  const open = () => new AgatStore(db,{seedDemo:false, artifactsDir:path.join(dir, "artifacts")});
  const store = open();
  let closed = false;
  const close = () => { if (!closed) store.close(); closed = true; };
  t.after(() => {close(); fs.rmSync(dir,{recursive:true, force:true});});
  return {store,open,close,...decisionFixture(store)};
}

test("the separate release approvals persist across a restart and never replace the active process", t => {
  const {store,actor,decide,view,action,close,open,preview,golden,runId} = setup(t,true);
  const before = store.getProcessPackState(pack.id);
  assert.equal(view().state.status, "empty");
  const draft = action("draft");
  for (const [command, status] of [["draft","draft"],["verify","verified"],["review","reviewed"],["approve","approved"]] as const) {
    const input = command === "draft" ? draft : action(command);
    const result = decide(input);
    assert.equal(result.state.status, status);
    assert.equal(result.replayed, false);
    const replay = decide(input);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, result.receipt);
    assert.deepEqual(replay.state, result.state);
    assert.equal(view().review?.runId, runId);
    assert.equal(view().review?.policySha256, preview.policySha256);
  }
  const state = view();
  assert.equal(state.state.total, 4);
  assert.deepEqual(state.state.recent.map(x => x.action), ["approve","review","verify","draft"]);
  assert.equal(state.state.policySha256,preview.policySha256);
  assert.deepEqual(decide(draft).state,state.state);
  assert.deepEqual(store.getProcessPackState(pack.id), before);
  for (const value of [actor.subject,draft.requestId,pack.sample.input,pack.sample.expected,pack.roles[0]!.systemPrompt,
    golden.command.experiments.reviewer!,golden.installation.knowledgeCollectionIds[0]!]) assert.ok(!JSON.stringify(state).includes(value));
  close();
  const next = open();
  try {
    assert.deepEqual(packDecisions(next,actor), state);
    assert.equal(decidePackRelease(next,actor,draft).replayed,true);
  } finally { next.close(); }
});

test("a stale parent, a changed request body, a claimed actor and a skipped review stay out of the journal", t => {
  const {actor,decide,action,view,candidate,evidence} = setup(t);
  const draft = action("draft"), another = action("draft");
  for (const raw of [{...draft,actor:"other"},{...draft,override:true},{...draft,requestId:"x"},{...draft,expectedRevision:"head"},
    {...draft,candidate:{...candidate,projectId:"other"}},{...draft,status:"approved"},{...draft,action:"publish"}]) {
    assert.throws(() => decide(raw),{status:400});
  }
  assert.throws(() => decide(action("verify")),{code:"pack_transition"});
  decide(draft);
  assert.throws(() => decide(draft,{...actor,subject:"different"}),{code:"pack_request"});
  assert.throws(() => decide({...draft,expectedRevision:view().state.revision}),{code:"pack_request"});
  assert.throws(() => decide(another),{code:"pack_revision"});
  assert.throws(() => decide(action("draft")),{code:"pack_transition"});
  assert.throws(() => decide(action("approve")),{code:"pack_transition"});
  const verify = action("verify");
  for (const key of ["goldenSha256","outcomeSha256","candidateSha256"]) {
    assert.throws(() => decide({...verify,evidence:{...evidence,[key]:"0".repeat(64)}}),{status:409});
  }
  decide(verify);
  assert.throws(() => decide({...action("review"),policySha256:"0".repeat(64)}),{code:"pack_stale"});
  assert.equal(view().state.total, 2);
});

test("designers propose, operators decide and readers cannot grant permissions", t => {
  const {actor,store,action,decide,view} = setup(t);
  const as = (role:"designer"|"operator"|"viewer"|"auditor"):ReleaseActor => ({...actor,subject:role,roles:new Set([role])});
  const designer=as("designer"), operator=as("operator");
  const draft=action("draft");
  assert.throws(() => decide(draft,operator),{status:403});
  assert.throws(() => decide(draft,{...designer,principalKind:"service"}),{status:403});
  assert.throws(() => decide(draft,{...designer,projectId:"unrelated"}),{status:403});
  decide(draft,designer);
  decide(action("verify"),designer);
  assert.throws(() => decide(action("review"),designer),{status:403});
  decide(action("review"),operator);
  assert.throws(() => decide(action("approve"),{...operator,principalKind:"service"}),{status:403});
  assert.throws(() => decide(action("reject"),as("auditor")),{status:403});
  assert.throws(() => packDecisions(store,as("viewer")),{status:403});
  decide(action("approve"),operator);
  assert.deepEqual(packDecisions(store,as("auditor")),view());
  store.createProject({id:"other",name:"Other"});
  assert.equal(packDecisions(store,{...actor,projectId:"other"}).state.total,0);
});

for (const change of ["score","run","source","settings"] as const) test("changing " + change + " blocks approval but still allows rejection", t => {
  const {store,golden,advance,action,decide,view} = setup(t);
  const reviewed = advance("draft","verify","review");
  const command = action("approve");
  if (change === "score") store.reviewEvalItem(golden.items.reviewer!,{overallScore:100,rationale:"New information"},"default","other");
  if (change === "run") sampleRun(store,golden);
  if (change === "source") store.ingestKnowledgeDocument(golden.installation.knowledgeCollectionIds[0]!,{name:"Extra",content:"New text"});
  if (change === "settings") store.db.prepare("UPDATE projects SET fleet_revision=fleet_revision+1 WHERE id=?").run("default");
  assert.throws(() => decide(command), {status:409});
  assert.deepEqual(view().state,reviewed.state);
  assert.equal(view().review,null);
  const result = decide(action("reject"));
  assert.equal(result.state.status,"rejected");
  assert.equal(result.state.total,4);
  assert.throws(() => decide(command),{code:"pack_revision"});
  const current = store.previewPackRelease(target);
  if (change !== "source") {
    const draft = {...action("draft"),candidate:{...target,candidateSha256:current.candidateSha256}};
    assert.equal(decide(draft).state.total,5);
  }
});

test("an incomplete or inconsistent decision chain cannot authorize the next action", t => {
  const {store,view,advance,action,decide} = setup(t);
  advance("draft","verify","review");
  const approve = action("approve");
  const row = store.db.prepare("SELECT id,data_json FROM events WHERE type=? ORDER BY id LIMIT 1").get(PACK_DECISION)!;
  const saved = String(row.data_json);
  for (const data of ["null","{bad",saved.replace(/"projectId":"default"/,'"projectId":"another"'),
    saved.replace("draft","approve"), saved.replace(/"key":"[0-9a-f]+"/,'"key":"'+"0".repeat(64)+'"')]) {
    assert.notEqual(data,saved);
    store.db.prepare("UPDATE events SET data_json=? WHERE id=?").run(data,Number(row.id));
    assert.throws(view,{code:"pack_journal"});
    assert.throws(() => decide(approve),{code:"pack_journal"});
  }
  store.db.prepare("DELETE FROM events WHERE id=?").run(Number(row.id));
  assert.throws(() => decide(approve),{code:"pack_journal"});
});

test("a corrupt receipt rolls back, so a retry can make exactly one decision", t => {
  const {store,view,action,decide} = setup(t);
  const draft = action("draft");
  store.db.exec("CREATE TEMP TRIGGER drop_decision AFTER INSERT ON events WHEN NEW.type='process.pack.decision' BEGIN UPDATE events SET data_json='{}' WHERE id=NEW.id; END");
  assert.throws(() => decide(draft),{code:"pack_journal"});
  store.db.exec("DROP TRIGGER drop_decision");
  assert.equal(view().state.total,0);
  assert.throws(() => store.atomic(() => decide(draft)),/отдельной транзакции/);
  assert.equal(decide(draft).state.total,1);
});

test("HTTP binds action and project on the server and rejects ambiguous or oversized envelopes", async t => {
  const {store} = setup(t);
  const config = {...loadConfig(),host:"127.0.0.1",port:0,serveWeb:false,adminToken:"decision-test-only",
    oidcEnabled:false,mcpEnabled:false,sandboxEnabled:false,a2aEnabled:false,localWorkerLauncherEnabled:false};
  const server = createCoordinatorServer(config, store);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1",resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    async function call(suffix:string, input?:unknown, token=config.adminToken) {
      const response = await fetch("http://127.0.0.1:" + (address as {port:number}).port + "/api/v1/process-packs/internal-report/release/" + suffix, {
        method:input === undefined ? "GET" : "POST", headers:{"content-type":"application/json","x-agat-admin-token":token},
        body:input === undefined ? undefined : typeof input === "string" ? input : JSON.stringify(input),
      });
      return {status:response.status, body:await response.json() as {candidateSha256?:string; state?:{status:string; revision:string; total:number}; replayed?:boolean}};
    }
    assert.equal((await call("decisions",undefined,"wrong")).status,401);
    assert.equal((await call("decisions")).body.state!.status,"empty");
    const preview = await call("preview",target);
    assert.match(preview.body.candidateSha256!,/^[a-f0-9]{64}$/);
    const draft = {requestId:randomUUID(),expectedRevision:null,candidate:{...target,candidateSha256:preview.body.candidateSha256}};
    const path = "decisions/draft";
    assert.equal((await call(path, draft, "wrong")).status,401);
    // An ordinary JSON parser would accept the last revision and create the draft.
    for (const first of [null,"0".repeat(64)]) {
      const duplicate = `{"requestId":"${draft.requestId}","expectedRevision":${JSON.stringify(first)},"expectedRevision":null,"candidate":${JSON.stringify(draft.candidate)}}`;
      assert.deepEqual(JSON.parse(duplicate),draft);
      assert.equal((await call(path,duplicate)).status,400);
    }
    for (const invalid of [{...draft,action:"approve"},{...draft,projectId:"other"},{...draft,actor:"user"},null,["draft"]]) {
      assert.equal((await call(path,invalid)).status,400);
    }
    assert.equal((await call("decisions")).body.state?.total,0);
    assert.equal((await call(path,{...draft,padding:"x".repeat(2048)})).status,413);
    const ok = await call(path,draft);
    assert.equal(ok.status,200);
    assert.equal(ok.body.state?.status,"draft");
    assert.equal((await call(path,draft)).body.replayed,true);
    assert.equal((await call("decisions/approve",{requestId:randomUUID(),expectedRevision:ok.body.state!.revision})).status,409);
    assert.equal((await call("decisions")).body.state?.total,1);
    assert.equal((await call("decisions/reject",{requestId:randomUUID(),expectedRevision:ok.body.state!.revision})).body.state?.status,"rejected");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("unqualified project profiles cannot occupy the example approval slot", t => {
  const {store,decide,action,golden,view} = setup(t);
  const knowledgeCollectionIds = golden.installation.knowledgeCollectionIds;
  for (const version of [2,3,4]) {
    const release = {version, manifestSha256:getInternalReportPack(version).manifestSha256};
    store.installProcessPack(pack.id, {...release, knowledgeCollectionIds, model:pack.defaults.model});
    store.activateProcessPack(pack.id, {...release, expectedActiveManifestSha256:target.manifestSha256});
    const {candidateSha256} = store.previewPackRelease(release);
    assert.ok(candidateSha256);
    assert.throws(() => decide({...action("draft"), candidate:{...release,candidateSha256}}), {code:"pack_stale"});
    assert.equal(view().state.total,0);
    store.activateProcessPack(pack.id, {...target, expectedActiveManifestSha256:release.manifestSha256});
  }
});

test("the viewer feed omits decision payloads while the authorized ledger retains the basis", t => {
  const {store,advance,evidence,view} = setup(t);
  advance("draft","verify");
  const events = (store.getOverview().events as Array<{type:string;data:unknown}>);
  for (const source of [events, store.listEvents(0,1000)]) {
    const decisions = source.filter(row => row.type === PACK_DECISION);
    assert.equal(decisions.length,2);
    assert.ok(decisions.every(row => row.data === null));
  }
  assert.equal(view().state.goldenSha256,evidence.goldenSha256);
  const row = store.db.prepare("SELECT data_json FROM events WHERE type=? ORDER BY id DESC LIMIT 1").get(PACK_DECISION)!;
  assert.deepEqual(JSON.parse(String(row.data_json)).decision.evidence, evidence);
});

test("a corrupt installation does not hide the revision needed to reject a pending decision", t => {
  const {store,advance,view,decide,action} = setup(t);
  const {state} = advance("draft","verify","review");
  store.db.prepare("UPDATE process_pack_installations SET installation_json='{}' WHERE project_id=?").run("default");
  assert.deepEqual(view(), {state, review:null});
  assert.throws(() => decide(action("approve")));
  assert.equal(decide(action("reject")).state.status, "rejected");
});

test("the partial index includes malformed run bindings so a damaged rejection cannot reopen a grant", t => {
  const {store,advance,action,decide,view,runId} = setup(t);
  advance("draft","verify","review","approve");
  const command = action("reject");
  decide(command);
  const plan = store.db.prepare("EXPLAIN QUERY PLAN SELECT id,data_json,created_at,run_id,stage_id,node_id FROM events WHERE project_id=? AND type='process.pack.decision' ORDER BY id").all("default");
  assert.match(JSON.stringify(plan), /idx_pack_decisions_project/);
  const before = view();
  store.db.exec("DROP INDEX idx_pack_decisions_project");
  assert.deepEqual(view(),before);
  store.db.prepare("UPDATE events SET run_id=? WHERE id=(SELECT max(id) FROM events WHERE type=?)").run(runId,PACK_DECISION);
  assert.throws(view,{code:"pack_journal"});
  assert.throws(() => decide(command),{code:"pack_journal"});
});
