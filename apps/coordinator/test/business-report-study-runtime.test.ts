import assert from "node:assert/strict";
import {test} from "node:test";
import {models,study} from "../../../scripts/lib/report-profile-study.js";
import {studyCode,studyRuntime} from "./report-study-runtime.js";

function local() {
  let inventory:object[] = [...models], active:object[] = [{...models[0],context_length:study.contextWindow}];
  const paths:string[] = [];
  const stub:typeof fetch = async(url,opts)=>{
    const path = String(url).slice("http://127.0.0.1:12340".length);
    assert.equal(url,"http://127.0.0.1:12340"+path);
    assert.equal(opts?.redirect,"error");
    assert.equal(opts?.method,path==="/api/generate" ? "POST" : "GET");
    if (path==="/api/generate") assert.deepEqual(JSON.parse(String(opts.body)),
      {model:models[0].name,prompt:"",stream:false,keep_alive:"30m"});
    paths.push(path);
    const data = path==="/api/tags" ? {models:inventory} : path==="/api/ps" ? {models:active} :
      path==="/api/version" ? {version:"0.40.22"} : {};
    return Response.json(data);
  };
  return {runtime:studyRuntime(12340,stub),paths,setInventory:(v:object[])=>{inventory=v;},setActive:(v:object[])=>{active=v;}};
}

test("model names and digests are checked before loading and the resident window is verified independently",async()=>{
  const f = local();
  assert.match(studyCode(),/^[a-f0-9]{64}$/);
  assert.equal(await f.runtime.prepare(),"0.40.22");
  assert.deepEqual(f.paths,["/api/tags","/api/version","/api/generate","/api/ps"]);
  await assert.rejects(f.runtime.verifyWindow());
  f.setActive([{...models[0],context_length:32768},models[1]]);
  assert.equal(await f.runtime.verifyWindow(),32768);
  const ok = {...models[0],context_length:32768};
  for (const values of [[],[ok,ok,models[1]],[{...ok,digest:"another"},models[1]],[{...ok,context_length:16384},models[1]],
    [ok,{...models[1],digest:"unplanned"}],[ok,models[1],models[1]]]) {
    f.setActive(values);
    await assert.rejects(f.runtime.verifyWindow());
    await assert.rejects(f.runtime.prepare());
  }
  for (const inventory of [[],[models[0]],[...models,models[0]],[models[0],{...models[1],digest:"other"}]]) {
    const g = local();
    g.setInventory(inventory);
    await assert.rejects(g.runtime.prepare());
    assert.deepEqual(g.paths,["/api/tags"]);
  }
  for (const port of [Number.NaN,1023,1234.5,65536]) assert.throws(()=>studyRuntime(port));
});
