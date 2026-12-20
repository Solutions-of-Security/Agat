import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgatStore } from "../src/database.js";
import { decodePolicy, projectPolicy, requireTransfer, setProjectPolicy } from "../src/project-transfer-policy.js";
import { modelPolicy, setModelPolicy, decodeModelPolicy } from "../src/model-transfer-policy.js";
import { programmaticFixture } from "./helpers/programmatic-access.js";

const initial = {enabled:true,revision:0,configurable:true};
const blocked = {enabled:false,revision:1,configurable:true};
const allowed = {enabled:true,revision:2,configurable:true};

for (const channel of ["model","agent","push","mcp"] as const) test(channel + " permission belongs to the authenticated project administrator", async t => {
  const f = await programmaticFixture();
  t.after(() => f.cleanup());
  const path = "/connections/" + channel + "-policy";
  const change = {enabled:false, revision:0};
  for (const role of ["viewer","designer","operator","auditor"] as const) {
    assert.equal((await f.api(f.token(role),path)).status,403);
    assert.equal((await f.api(f.token(role),path,"PUT",change)).status,403);
  }
  const token = f.token("admin");
  const put = (body:unknown) => f.api(token,path,"PUT",body);
  assert.equal((await f.api(token,path+"?project=beta","PUT",change)).status,400);
  for (const bad of [null, [], {}, {revision:0}, {enabled:false}, {enabled:0,revision:0},
    {...change,revision:-1},{...change,revision:0.5},{...change,project:"beta"},{...change,actor:"other"}]) {
    assert.equal((await put(bad)).status,400,JSON.stringify(bad));
  }
  assert.deepEqual(await (await f.api(token,path)).json(),initial);
  assert.deepEqual(await (await put(change)).json(),blocked);
  assert.equal((await put(change)).status,409);
  assert.deepEqual(await (await put({enabled:false,revision:1})).json(),blocked);
  assert.deepEqual(await (await f.api(token,path)).json(),blocked);
  assert.deepEqual(projectPolicy(f.store,"beta",channel),initial);
  assert.deepEqual(projectPolicy(f.store,"alpha",channel === "model" ? "agent" : "model"),initial);
  assert.deepEqual(await (await put({enabled:true,revision:1})).json(),allowed);
  const logs = f.store.db.prepare("SELECT actor,action,revision FROM model_audit WHERE project_id=? ORDER BY revision").all("alpha");
  const target = channel === "model" ? "external-models" : channel === "agent" ? "direct-agents" : channel === "push" ? "a2a-push" : "mcp-http";
  assert.deepEqual(logs.map(log => [log.action,log.revision]),[["deny-" + target,1],["allow-" + target,2]]);
  assert.ok(logs.every(log => typeof log.actor === "string" && log.actor.length));
});

test("SQLite upgrades existing projects, rolls back with the audit and preserves a project refusal on restart", t => {
  const temp = mkdtempSync(join(tmpdir(),"agat-model-permission-"));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const file = join(temp,"state.sqlite");
  const open = () => new AgatStore(file,{seedDemo:false});
  const original = open();
  original.createProject({id:"other",name:"Other"});
  original.close();
  const previous = new DatabaseSync(file);
  previous.exec("ALTER TABLE projects DROP COLUMN external_models_enabled; ALTER TABLE projects DROP COLUMN external_models_revision;");
  previous.exec("ALTER TABLE projects DROP COLUMN direct_agents_enabled; ALTER TABLE projects DROP COLUMN direct_agents_revision;");
  previous.exec("ALTER TABLE projects DROP COLUMN a2a_push_enabled; ALTER TABLE projects DROP COLUMN a2a_push_revision;");
  previous.exec("ALTER TABLE projects DROP COLUMN mcp_http_enabled; ALTER TABLE projects DROP COLUMN mcp_http_revision;");
  previous.exec("ALTER TABLE a2a_push_configs DROP COLUMN policy_revision;");
  previous.close();
  const store = open();
  try {
    assert.deepEqual(modelPolicy(store,"other"),initial);
    const refuse = () => setModelPolicy(store,"other","owner",{enabled:false,revision:0});
    store.db.exec("CREATE TRIGGER reject_policy BEFORE INSERT ON model_audit BEGIN SELECT RAISE(ABORT,'no audit'); END;");
    const denyDirect = () => setProjectPolicy(store,"other","agent","owner",{enabled:false,revision:0});
    const denyPush = () => setProjectPolicy(store,"other","push","owner",{enabled:false,revision:0});
    const denyMcp = () => setProjectPolicy(store,"other","mcp","owner",{enabled:false,revision:0});
    assert.throws(denyMcp,/no audit/);
    assert.deepEqual(projectPolicy(store,"other","mcp"),initial);
    assert.throws(denyPush,/no audit/);
    assert.deepEqual(projectPolicy(store,"other","push"),initial);
    assert.throws(denyDirect,/no audit/);
    assert.deepEqual(projectPolicy(store,"other","agent"),initial);
    assert.throws(refuse,/no audit/);
    assert.deepEqual(modelPolicy(store,"other"),initial);
    store.db.exec("DROP TRIGGER reject_policy;");
    assert.deepEqual(refuse(),blocked);
    assert.equal(requireTransfer(store,"other","agent"),0);
    assert.deepEqual(denyDirect(),blocked);
    assert.equal(requireTransfer(store,"other","push"),0);
    assert.deepEqual(denyPush(),blocked);
    assert.equal(requireTransfer(store,"other","mcp"),0);
    assert.deepEqual(denyMcp(),blocked);
  } finally { store.close(); }
  const next = open();
  try {
    assert.deepEqual(modelPolicy(next,"other"),blocked);
    assert.deepEqual(modelPolicy(next,"default"),initial);
    assert.throws(()=>setModelPolicy(next,"other","owner",{enabled:true,revision:0}),/изменилось/);
    assert.throws(()=>modelPolicy(next,"missing"),/недоступен/);
    assert.equal(next.db.prepare("SELECT COUNT(*) AS n FROM model_audit").get()?.n,4);
    assert.deepEqual(projectPolicy(next,"other","mcp"),blocked);
    assert.equal(requireTransfer(next,"default","mcp"),0);
    assert.deepEqual(projectPolicy(next,"other","push"),blocked);
    assert.equal(requireTransfer(next,"default","push"),0);
    assert.throws(()=>requireTransfer(next,"other","agent",0),/запрещены/);
    assert.equal(requireTransfer(next,"default","agent"),0);
    assert.deepEqual(setProjectPolicy(next,"other","agent","owner",{enabled:true,revision:1}),allowed);
    assert.throws(()=>requireTransfer(next,"other","agent",0),/изменилось/);
    assert.equal(requireTransfer(next,"other","agent",2),2);
  } finally { next.close(); }
});

test("legacy settings are read-only, damaged policy fields cannot enable outbound requests", () => {
  assert.deepEqual(decodePolicy({},"mcp"),{...initial,configurable:false});
  assert.deepEqual(decodePolicy({},"push"),{...initial,configurable:false});
  assert.deepEqual(decodePolicy({},"agent"),{...initial,configurable:false});
  assert.deepEqual(decodeModelPolicy({}),{...initial,configurable:false});
  for (const [enabled,revision] of [[undefined,2],[1,undefined],[null,1],[0,0],[1,1],[0,2],[2,3],[1,-1],[1,1.5],[1,2147483648],["1",0]]) {
    assert.throws(()=>decodePolicy({mcp_http_enabled:enabled,mcp_http_revision:revision},"mcp"),/настройки/);
    assert.throws(()=>decodePolicy({a2a_push_enabled:enabled,a2a_push_revision:revision},"push"),/настройки/);
    assert.throws(()=>decodePolicy({direct_agents_enabled:enabled,direct_agents_revision:revision},"agent"),/настройки/);
    assert.throws(()=>decodeModelPolicy({external_models_enabled:enabled,external_models_revision:revision}),/настройки/);
  }
});

test("adding direct permissions preserves the model restriction and never repairs a missing denial with a default", t => {
  const temp = mkdtempSync(join(tmpdir(),"agat-direct-upgrade-"));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const file = join(temp,"previous.sqlite");
  const open = () => new AgatStore(file,{seedDemo:false});
  const original = open();
  setModelPolicy(original,"default","owner",{enabled:false,revision:0});
  original.close();
  const previous = new DatabaseSync(file);
  previous.exec("ALTER TABLE projects DROP COLUMN direct_agents_enabled; ALTER TABLE projects DROP COLUMN direct_agents_revision;");
  previous.close();
  const upgraded = open();
  try {
    assert.deepEqual(modelPolicy(upgraded,"default"),blocked);
    assert.deepEqual(projectPolicy(upgraded,"default","agent"),initial);
    assert.deepEqual(setProjectPolicy(upgraded,"default","agent","owner",{enabled:false,revision:0}),blocked);
  } finally { upgraded.close(); }
  const partial = new DatabaseSync(file);
  partial.exec("ALTER TABLE projects DROP COLUMN direct_agents_enabled;");
  partial.close();
  assert.throws(open,/Неполная схема разрешений/);
  const check = new DatabaseSync(file,{readOnly:true});
  try {
    assert.equal(check.prepare("SELECT direct_agents_revision FROM projects WHERE id='default'").get()?.direct_agents_revision,1);
    assert.equal(check.prepare("PRAGMA table_info(projects)").all().some(column=>column.name==="direct_agents_enabled"),false);
  } finally { check.close(); }
});
