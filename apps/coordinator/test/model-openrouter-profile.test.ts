import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { modelLabel } from "../src/connection-registry.js";
import { connectionStatus } from "../src/connection-status.js";
import { AgatStore } from "../src/database.js";
import { approvedEndpoint, prepareGeneration, type ProviderConfig } from "../src/model-providers.js";
import { pinned } from "../src/model-connections.js";

const router:ProviderConfig={provider:"openrouter",model:"vendor/answer",endpoint:"https://openrouter.ai/api/v1",
  upstream:"vendor/us",maxTokens:256,contextWindow:4096,inputMicros:2,outputMicros:8};
const messages=[{role:"user" as const,content:"Summarize the totals."}];
const indirect=["vendor/model:online","vendor/model:ONLINE","vendor/model:free:online",
  "vendor/model:online:nitro","@preset/editor","vendor/answer@preset/key","vendor/answer@PRESET/key:free",
  "openrouter/auto","openrouter/auto-beta","openrouter/auto-code","openrouter/free","OpenRouter/Fusion:free",
  "openrouter/pareto","nvidia/switchyard"];
const options={...router,name:"Summary",apiKey:"synthetic-profile-only-key",inputMicros:2,outputMicros:8,budgetMicros:10000};

function fixture(t:TestContext) {
  const store=new AgatStore(":memory:",{seedDemo:false,modelEndpoints:[router.endpoint],
    credentialsKey:"synthetic-profile-test-key-local-only"});
  t.after(()=>store.close());
  return store;
}

test("base OpenRouter requests explicitly opt out of optional transformations without enabling server tools",()=>{
  for(const model of ["vendor/text","vendor/online","vendor/auto","vendor/model:free","vendor/model@20260101"]) {
    const {body,budget}=prepareGeneration({...router,model},messages);
    const request=JSON.parse(body);
    assert.deepEqual(request,{model,messages,stream:false,max_tokens:256,
      plugins:["web","file-parser","response-healing","context-compression","fusion","auto-router",
        "auto-beta-router","pareto-router"].map(id=>({id,enabled:false})),
      provider:{only:["vendor/us"],order:["vendor/us"],data_collection:"deny",allow_fallbacks:false,require_parameters:true,
        max_price:{prompt:"2",completion:"8",request:"0"}}});
    assert.equal(budget.requestBytes,Buffer.byteLength(body));
  }
  const compatible=prepareGeneration({...router,model:"local:online",provider:"openai-compatible",
    endpoint:"http://127.0.0.1:11434/v1"},messages);
  assert.deepEqual(JSON.parse(compatible.body),{model:"local:online",messages,stream:false,max_tokens:256});
});

test("indirect OpenRouter targets are rejected before creation and serialization",t=>{
  const registry=fixture(t).modelConnections;
  for(const model of indirect) {
    assert.throws(()=>registry.create("default",{...options,model},"admin"),/напрямую/);
    assert.throws(()=>prepareGeneration({...router,model},messages),/напрямую/);
  }
  assert.deepEqual(registry.summary("default").connections,[]);
  assert.deepEqual(registry.summary("default").calls,[]);
});

test("an allowlisted OpenRouter host still requires its provider adapter",t=>{
  for (const endpoint of [router.endpoint,"https://openrouter.ai./api/v1","https://eu.openrouter.ai/api/v1"]) {
    for(const provider of ["openai-compatible","ollama"] as const) {
      assert.throws(()=>approvedEndpoint(provider,endpoint,[endpoint]),/подключение OpenRouter/);
    }
  }
  assert.throws(()=>fixture(t).modelConnections.create("default",{...options,provider:"openai-compatible"},"admin"),
    /подключение OpenRouter/);
  const other="https://notopenrouter.ai/v1";
  assert.equal(approvedEndpoint("openai-compatible",other,[other]),other);
});

for(const [label,change] of [["online",{model:"vendor/answer:online"}],["preset",{model:"@preset/example"}],
  ["compatible",{provider:"openai-compatible"}]] as const) {
  test("legacy "+label+" is visible for retirement but unavailable to new or pinned calls",async t=>{
    const store=fixture(t);
    const registry=store.modelConnections;
    const c=registry.create("default",options,"admin");
    const channels={mcpEnabled:false,a2aEnabled:false,a2aOutboundEnabled:false};
    const status=()=>connectionStatus(store,"default",channels,{kind:"model",id:c.id},null)?.code;
    assert.equal(status(),"configured");
    const previous=store.db.prepare("SELECT config_json FROM model_connections WHERE id=?").get(c.id)!;
    const old=JSON.stringify({...JSON.parse(String(previous.config_json)),...change});
    store.db.prepare("UPDATE model_connections SET config_json=? WHERE id=?").run(old,c.id);
    assert.equal(status(),"invalid-settings");
    assert.equal(modelLabel(old,channels,[router.endpoint]).channelEnabled,false);
    assert.equal(registry.runOptions("default").find(item=>item.reference===c.reference)?.enabled,false);
    const reason=/напрямую|подключение OpenRouter/;
    assert.throws(()=>registry.resolve("default",pinned(c)),reason);
    await assert.rejects(registry.catalog("default",c.id),reason);
    await assert.rejects(registry.endpointSnapshot("default",c.id,1),reason);
    assert.equal(registry.summary("default").calls.length,0);
    assert.equal(registry.update("default",c.id,{revision:1,enabled:false},"admin").enabled,false);
    assert.equal(status(),"disabled");
    assert.throws(()=>registry.update("default",c.id,{revision:2,enabled:true},"admin"),reason);
    assert.equal(registry.retire("default",c.id,2,"admin")?.archived,true);
    assert.throws(()=>registry.update("default",c.id,{revision:3,restore:true,apiKey:options.apiKey},"admin"),reason);
    const final=registry.summary("default").connections.find(item=>item.id===c.id)!;
    assert.ok(final.archive);
    assert.equal(status(),"archived");
    assert.equal(final.revision,3);
    assert.equal(final.enabled,false);
    assert.equal(final.hasKey,false);
  });
}

test("only valid pinned token price ceilings can be used for OpenRouter generation",()=>{
  for (const value of [undefined,null,false,0,-1,1.5,1_000_001,NaN,Infinity,"2"]) {
    for (const key of ["inputMicros","outputMicros"]) {
      assert.throws(()=>prepareGeneration({...router,[key]:value},messages),/границу тарифа/);
    }
  }
  for (const [inputMicros,outputMicros] of [[1,1000000],[1000000,1],[51,812]] as const) {
    const config={...router,inputMicros,outputMicros,max_price:{request:"1"},providerOptions:{max_price:{prompt:"0"}}};
    const {body,budget}=prepareGeneration(config,messages);
    const request=JSON.parse(body);
    assert.deepEqual(request.provider.max_price,{prompt:String(inputMicros),completion:String(outputMicros),request:"0"});
    assert.equal(request.max_price,undefined);
    assert.equal(request.providerOptions,undefined);
    assert.equal(Buffer.byteLength(body),budget.requestBytes);
  }
});
