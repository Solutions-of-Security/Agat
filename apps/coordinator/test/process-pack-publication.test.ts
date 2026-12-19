import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import { randomUUID } from "node:crypto";
import { deploymentSnapshot } from "../src/deployment.js";
import { loadConfig } from "../src/config.js";
import { createCoordinatorServer } from "../src/server.js";
import { AgatStore } from "../src/database.js";
import { publishedPack, type ReleaseActor } from "../src/process-pack-decisions.js";
import { digest, PACK_DECISION } from "../src/process-pack-journal.js";
import { getInternalReportPack } from "../src/process-packs.js";
import { decisionFixture } from "./pack-decision-fixture.js";
import { pack, sampleRun, target } from "./pack-golden-fixture.js";

function setup(t: TestContext, context?: Parameters<typeof decisionFixture>[2]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agat-pack-publication-"));
  const open = () => new AgatStore(path.join(dir,"store.sqlite"), {seedDemo:false, artifactsDir:path.join(dir, "artifacts")});
  const store = open();
  t.after(() => {store.close(); fs.rmSync(dir, {recursive:true, force:true});});
  const test = decisionFixture(store,{},context);
  const read = (actor: ReleaseActor = test.actor) => publishedPack(store, actor);
  const {outcome} = test.preview;
  assert.ok(outcome?.status === "recorded");
  const {filePath} = store.getArtifactDownload(outcome.artifactId)!;
  return {store, open, read, filePath, ...test};
}

const unpublished = {status:"unpublished",publication:null};
const changed = {status:"changed",publication:null};
const unavailable = {status:"file_unavailable",publication:null};

test("only a human administrator publishes and withdraws, and readers see only the verified version", t => {
  const {store,open,actor,decide,read,view,action,advance} = setup(t);
  const viewer:ReleaseActor = {...actor, roles:new Set(["viewer"])};
  const operator:ReleaseActor = {...actor, roles:new Set(["operator"])};
  const before = store.getProcessPackState(pack.id);
  assert.deepEqual(read(viewer), unpublished);
  assert.throws(() => read({...viewer,projectIds:new Set(["other"])}),{status:403});
  for (const step of ["publish","observe","rollback"] as const) assert.throws(() => decide(action(step)),{code:"pack_transition"});
  advance("draft","verify","review","approve");
  assert.deepEqual(read(),unpublished);
  const publish = action("publish");
  assert.throws(() => decide(publish,operator),{status:403});
  assert.throws(() => decide(publish,{...actor,principalKind:"service"}),{status:403});
  assert.throws(() => decide({...publish,health:"current"}),{status:400});
  const {receipt,state} = decide(publish);
  assert.equal(state.status, "published");
  assert.equal(receipt.health, "current");
  assert.deepEqual(state.publication, {revision:receipt.revision, publishedAt:receipt.createdAt,
    lastCheckedAt:receipt.createdAt, observations:0, health:"current"});
  const visible = {status:"current", publication:{...target,revision:receipt.revision,publishedAt:receipt.createdAt}};
  assert.deepEqual(read(viewer),visible);
  const other = open();
  try { assert.deepEqual(publishedPack(other,viewer), visible); } finally { other.close(); }
  store.createProject({id:"other",name:"Other"});
  assert.deepEqual(read({...viewer,projectId:"other",projectIds:new Set(["other"])}),unpublished);
  assert.throws(() => decide(action("reject")),{status:409});
  const observe = action("observe"), stale = action("rollback");
  assert.throws(() => decide({...observe,health:"changed"}),{status:400});
  assert.throws(() => decide(observe,viewer),{status:403});
  const observation = decide(observe,operator);
  assert.equal(observation.state.publication?.observations,1);
  assert.equal(observation.state.publication?.lastCheckedAt,observation.receipt.createdAt);
  assert.deepEqual(read(),visible);
  assert.throws(() => decide(stale), {code:"pack_revision"});
  const withdrawal = action("rollback");
  assert.throws(() => decide(withdrawal,operator),{status:403});
  assert.throws(() => decide(withdrawal,{...actor,principalKind:"service"}),{status:403});
  const retired = decide(withdrawal);
  assert.equal(retired.state.status,"rolled_back");
  assert.equal(retired.state.publication,null);
  assert.equal(view().review,null);
  assert.deepEqual(read(),unpublished);
  assert.deepEqual(store.getProcessPackState(pack.id), before);
  store.getArtifactDownload = () => assert.fail("no file reads on replay");
  for (const replay of [publish,observe,withdrawal]) {
    const previous = decide(replay,replay === observe ? operator : actor);
    assert.equal(previous.replayed,true);
    assert.deepEqual(previous.state, retired.state);
  }
  assert.equal(advance("draft").state.total,8);
  assert.deepEqual(read(),unpublished);
});

test("the exact bytes must be readable at commit and every time the published version is requested", t => {
  const {store,filePath,decide,action,advance,view,read} = setup(t);
  const approved = advance("draft","verify","review","approve");
  const contents = fs.readFileSync(filePath);
  const corrupt = () => fs.writeFileSync(filePath,Buffer.alloc(contents.length,32));
  const publish = action("publish");
  const original = store.packDecisionWrite.bind(store);
  store.packDecisionWrite = work => original(() => { corrupt(); return work(); });
  assert.throws(() => decide(publish), {status:503,code:"pack_file"});
  assert.deepEqual(view(),approved);
  store.packDecisionWrite = original;
  assert.throws(() => decide(publish), {status:503});
  fs.writeFileSync(filePath,contents);
  const active = decide(publish);
  assert.equal(active.replayed,false);
  assert.equal(read().status,"current");
  corrupt();
  assert.deepEqual(read(), unavailable);
  assert.deepEqual(view().state,active.state);
  const observation = decide(action("observe"));
  assert.equal(observation.receipt.health,"file_unavailable");
  fs.writeFileSync(filePath,contents);
  assert.equal(read().status,"current");
  assert.equal(view().state.publication?.health,"file_unavailable");
  const healthy = decide(action("observe"));
  assert.equal(healthy.state.publication?.health,"current");
  assert.equal(healthy.state.publication?.observations,2);
  fs.unlinkSync(filePath);
  assert.deepEqual(read(),unavailable);
  assert.equal(decide(action("rollback")).state.total,8);
  assert.deepEqual(read(),unpublished);
});

for (const drift of ["score","run","corrupt","switch"] as const) test("a change in " + drift + " hides the publication and allows withdrawal", t => {
  const {store,advance,golden,action,decide,view,read} = setup(t);
  advance("draft","verify","review","approve","publish");
  if (drift === "score") store.reviewEvalItem(golden.items.reviewer!,{overallScore:100,rationale:"Updated"},"default","other");
  if (drift === "run") sampleRun(store,golden);
  if (drift === "corrupt") store.db.prepare("UPDATE process_pack_installations SET installation_json='{}' WHERE project_id=?").run("default");
  if (drift === "switch") {
    const next = {version:2, manifestSha256:getInternalReportPack(2).manifestSha256};
    store.installProcessPack(pack.id, {...next, model:pack.defaults.model, knowledgeCollectionIds:golden.installation.knowledgeCollectionIds});
    store.activateProcessPack(pack.id, {...next,expectedActiveManifestSha256:target.manifestSha256});
    assert.deepEqual(read(),changed);
    store.activateProcessPack(pack.id, {...target,expectedActiveManifestSha256:next.manifestSha256});
  }
  assert.deepEqual(read(),changed);
  assert.equal(view().review,null);
  const observation = decide(action("observe"));
  assert.equal(observation.receipt.health,"changed");
  assert.equal(observation.state.publication?.health,"changed");
  assert.equal(decide(action("rollback")).state.status,"rolled_back");
  assert.deepEqual(read(),unpublished);
});

test("a concurrent withdrawal during cache preparation takes precedence over an earlier snapshot", t => {
  const {store,advance,action,decide,view,read} = setup(t);
  advance("draft","verify","review","approve","publish");
  const withdraw = action("rollback");
  const original = store.getArtifactDownload.bind(store);
  store.getArtifactDownload = (id,project) => {
    const file = original(id,project);
    decide(withdraw);
    return file;
  };
  assert.deepEqual(read(),unpublished);
  assert.equal(view().state.total,6);
});

test("the observation is covered by the revision and cannot be supplied or rewritten", t => {
  const {store,advance,read,view} = setup(t);
  advance("draft","verify","review","approve","publish","observe");
  store.db.prepare("UPDATE events SET data_json=REPLACE(data_json,?,?) WHERE id=(SELECT max(id) FROM events WHERE type=?)")
    .run('"current"', '"changed"', PACK_DECISION);
  assert.throws(read,{code:"pack_journal"});
  assert.throws(view,{code:"pack_journal"});
});

test("HTTP derives every publication action and exposes only a live project summary", async t => {
  const config = {...loadConfig(), host:"127.0.0.1", port:0, serveWeb:false, adminToken:"publication-fixture",
    oidcEnabled:false, mcpEnabled:false, sandboxEnabled:false, a2aEnabled:false, localWorkerLauncherEnabled:false};
  const runtime = {mode:"database" as const, connected:true};
  const {store,command,evidence,actor} = setup(t,{runtime, mcpEnabled:false, deployment:deploymentSnapshot(config,{runtime})});
  const server = createCoordinatorServer(config,store);
  try {
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = "http://127.0.0.1:" + address.port + "/api/v1/process-packs/internal-report/release/";
    const request = (path:string, input?:unknown, token = config.adminToken) => fetch(base + path, {
      method:input ? "POST" : "GET", headers:{"content-type":"application/json","x-agat-admin-token":token},
      body:input ? JSON.stringify(input) : undefined,
    });
    assert.equal((await request("published",undefined,"wrong")).status,401);
    assert.deepEqual(await (await request("published")).json(),unpublished);
    const preview = await (await request("preview",target)).json() as ReturnType<AgatStore["previewPackRelease"]>;
    const candidate = {...target,candidateSha256:preview.candidateSha256};
    const evaluated = await (await request("evaluate",{...command,...candidate})).json() as ReturnType<AgatStore["evaluatePackRelease"]>;
    assert.ok(evaluated.goldenSha256 && evaluated.preview.outcome?.outcomeSha256,JSON.stringify(evaluated));
    let expectedRevision:string|null = null;
    for (const [step,fields] of [
      ["draft",{candidate}],
      ["verify",{evidence:{...evidence,...candidate,goldenSha256:evaluated.goldenSha256,outcomeSha256:evaluated.preview.outcome.outcomeSha256}}],
      ["review",{policySha256:preview.policySha256}],["approve",{}],["publish",{}],["observe",{}],["rollback",{}],
    ] as const) {
      const input:Record<string,unknown> = {...fields,requestId:randomUUID(),expectedRevision};
      const path = "decisions/" + step;
      if (step === "publish" || step === "observe" || step === "rollback") {
        assert.equal((await request(path,input,"wrong")).status,401);
        assert.equal((await request(path,{...input,health:"current"})).status,400);
      }
      const response = await request(path,input);
      const body = await response.json() as {state:{revision:string}};
      assert.equal(response.status,200,JSON.stringify(body));
      expectedRevision = body.state.revision;
      const visible = await (await request("published")).json() as ReturnType<typeof publishedPack>;
      if (step === "publish" || step === "observe") {
        assert.equal(visible.status,"current");
        assert.deepEqual(publishedPack(store,actor),changed, "a different deployment cannot borrow the receipt");
      }
      else assert.deepEqual(visible,unpublished);
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("roles alone cannot make an unidentified OIDC principal a human decision maker", t => {
  const {actor,store,decide,action,read} = setup(t);
  const unknown: ReleaseActor = {...actor,local:false,subject:"unknown-kind"};
  for (const step of ["draft","verify","review","approve","publish","observe","rollback"] as const) {
    const command = action(step);
    assert.throws(() => decide(command,unknown),{code:"pack_role",status:403});
    assert.throws(() => decide(command,{...unknown,principalKind:"service"}),{code:"pack_role",status:403});
    assert.throws(() => decide(command,{...actor,credentialId:"unclassified"}),{code:"pack_role",status:403});
    decide(command,{...actor,principalKind:"user",credentialId:"known"});
    assert.deepEqual(publishedPack(store,unknown),read());
  }
  assert.throws(() => decide(action("reject"),unknown),{code:"pack_role",status:403});
});

test("a changed publication timestamp invalidates the receipt, even when the replacement is a valid date", t => {
  const {store,advance,action,decide,read} = setup(t);
  advance("draft","verify","review","approve","publish");
  const observe = action("observe");
  decide(observe);
  store.db.prepare("UPDATE events SET created_at=? WHERE type=? AND id=(SELECT MAX(id) FROM events WHERE type=?)")
    .run("2036-01-01T00:00:00.000Z",PACK_DECISION,PACK_DECISION);
  assert.throws(read,{code:"pack_journal"});
  assert.throws(() => decide(observe),{code:"pack_journal"});
});

test("the last untimed draft can be verified but a newer decision cannot drop its timestamp", t => {
  const {store,decide,action,advance,view} = setup(t);
  const draft = action("draft");
  decide(draft);
  const legacy = () => {
    const row = store.db.prepare("SELECT id,data_json FROM events WHERE type=? ORDER BY id DESC LIMIT 1").get(PACK_DECISION)!;
    const data = JSON.parse(String(row.data_json));
    delete data.decidedAt;
    data.revision = digest(["internal-report.decision.v1",data.projectId,data.decision,data.actor.identity,data.actor.key]);
    store.db.prepare("UPDATE events SET data_json=? WHERE id=?").run(JSON.stringify(data),Number(row.id));
  };
  legacy();
  assert.equal(decide(draft).replayed,true);
  assert.equal(advance("verify","review").state.status,"reviewed");
  legacy();
  assert.throws(view,{code:"pack_journal"});
});
