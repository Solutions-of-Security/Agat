import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { modelCatalog, type ProviderConfig } from "../src/model-providers.js";
import { programmaticFixture } from "./helpers/programmatic-access.js";

const router:ProviderConfig = {provider:"openrouter", endpoint:"https://openrouter.ai/api/v1",
  model:"org/model", upstream:"vendor", maxTokens:100};
const observedAt = "2026-05-03T01:02:03.400Z";
const item = {id:router.model, name:"Ignored name", context_length:131072,
  architecture:{input_modalities:["text","image"], output_modalities:["text"]},
  endpoints:["/api/v1/chat/completions"], supported_parameters:["tools","response_format","structured_outputs"],
  top_provider:{context_length:65536, max_completion_tokens:8192},
  pricing:{prompt:"0.000000000000012300", completion:"1e-7", request:"0", input_cache_read:"0.01",
    input_cache_write:"0.2", internal_reasoning:"-1", overrides:[{description:"do not copy"}]},
  description:"private content"};

test("OpenRouter model listing has distinct limits, exact advisory rates and an observation time", () => {
  const result=modelCatalog(router,{data:[item]},observedAt);
  assert.deepEqual(result,{partial:false, observedAt, models:[{
    id:router.model,tools:true,structured:true,openRouter:{
      observedAt,contextLength:131072,topProvider:{contextLength:65536,maxCompletionTokens:8192},
      chat:true,textInput:true,textOutput:true,
      capabilities:{tools:true,toolChoice:false,structuredOutputs:true,responseFormat:true},
      pricingUsd:{promptPerToken:"0.000000000000012300",completionPerToken:"1e-7",perRequest:"0",
        cachedInputPerToken:"0.01",cacheWritePerToken:"0.2",reasoningPerToken:null,conditional:true},
    },
  }]});
});

test("unknown OpenRouter capabilities and prices stay unknown, unlike explicit exclusions and zero", () => {
  const result=modelCatalog(router,{data:[{id:"unknown",context_length:-5,top_provider:{context_length:3.2,
    max_completion_tokens:1e23}, architecture:{input_modalities:[null,"text"]},supported_parameters:["tools",1],
    pricing:{prompt:0,completion:"-1",request:"1 USD",input_cache_read:"",input_cache_write:"1e999",internal_reasoning:" 0"}},
    {id:"excluded",supported_parameters:[],endpoints:[],pricing:{request:"0.0",overrides:[]}}]},observedAt);
  const unknown = result.models[0]!;
  assert.equal(unknown.tools,false);
  assert.deepEqual(unknown.openRouter,{observedAt,contextLength:null,topProvider:{contextLength:null,maxCompletionTokens:null},
    chat:null,textInput:null,textOutput:null,capabilities:{tools:null,toolChoice:null,structuredOutputs:null,responseFormat:null},
    pricingUsd:{promptPerToken:null,completionPerToken:null,perRequest:null,cachedInputPerToken:null,cacheWritePerToken:null,
      reasoningPerToken:null,conditional:null}});
  const excluded=result.models[1]!.openRouter!;
  assert.equal(excluded.capabilities.tools,false);
  assert.equal(excluded.chat,false);
  assert.equal(excluded.pricingUsd.perRequest,"0.0");
  assert.equal(excluded.pricingUsd.conditional,false);
});

test("ambiguous entries cannot masquerade as a specific OpenRouter model and partial listings are flagged", () => {
  assert.throws(()=>modelCatalog(router,{data:[item,item]}),/Повторяющийся/);
  assert.throws(()=>modelCatalog(router,{models:[]}),/каталог/);
  const partial=modelCatalog(router,{data:[{name:router.model},{id:"invalid\nid"},{id:" org/model "},null]});
  assert.equal(partial.partial,true);
  assert.deepEqual(partial.models,[]);
  assert.ok(modelCatalog(router,{data:[],has_more:true}).partial);
  const many=modelCatalog({...router,provider:"anthropic"},{data:Array(5001).fill(item)});
  assert.equal(many.partial,true);
  assert.equal(many.models.length,5000);
  assert.deepEqual(many.models[0],{id:router.model,tools:true,structured:true});
  assert.deepEqual(modelCatalog({...router,provider:"ollama"},{models:[{name:"local:7b"}]}).models,
    [{id:"local:7b",tools:false,structured:false}]);
});

async function fixture(t: TestContext) {
  const key="synthetic-catalog-credential";
  const requests:string[]=[];
  const provider=http.createServer((req,res)=>{
    requests.push(req.method+" "+req.url+" "+(req.headers.authorization==="Bearer "+key));
    res.setHeader("content-type","application/json");
    respond(res);
  });
  let respond=(res:http.ServerResponse)=>{res.end(JSON.stringify({data:[{id:"alpha"}]}));};
  provider.listen(0,"127.0.0.1");
  await once(provider,"listening");
  t.after(()=>{provider.closeAllConnections();provider.close();});
  const endpoint="http://127.0.0.1:"+(provider.address() as {port:number}).port+"/v1";
  const f=await programmaticFixture({modelEndpoint:endpoint});
  t.after(()=>f.cleanup());
  const registry=f.store.modelConnections;
  const model=registry.create("alpha",{provider:"openai-compatible",endpoint,name:"Test",model:"alpha",apiKey:key},"admin");
  const path="/model-connections/"+model.id+"/catalog";
  return {registry,model,path,requests,key,post:(role:"admin"|"viewer",query="")=>f.api(f.token(role),path+query,"POST"),
    reply:(fn:typeof respond)=>{respond=fn;}};
}

test("checking a catalog is admin only, unbilled and bound to the saved project and connection", async t=>{
  const f=await fixture(t);
  const before=f.registry.summary("alpha");
  assert.equal((await f.post("viewer")).status,403);
  assert.equal((await f.post("admin","?revision=2")).status,409);
  for (const value of ["","-1","01","0","1.0","1&revision=1","9007199254740993"]) {
    assert.equal((await f.post("admin","?revision="+value)).status,400);
  }
  assert.equal(f.requests.length,0);
  const start=Date.now();
  const response=await f.post("admin","?revision=1");
  assert.equal(response.status,200);
  assert.equal(response.headers.get("content-location"),"/api/v1"+f.path);
  assert.equal(response.headers.get("x-agat-project-id"),"alpha");
  assert.equal(response.headers.get("x-agat-model-revision"),"1");
  assert.equal(response.headers.get("x-agat-catalog-partial"),"false");
  assert.match(response.headers.get("cache-control")??"",/no-store/);
  const at=Date.parse(response.headers.get("x-agat-catalog-observed-at")??"");
  assert.ok(at>=start && at<=Date.now());
  assert.deepEqual(await response.json(),[{id:"alpha",tools:false,structured:false}]);
  assert.deepEqual(f.requests,["GET /v1/models true"]);
  assert.deepEqual(f.registry.summary("alpha"),before);
});

test("catalog responses cannot reflect JSON escaped credentials, including deeply nested fields", async t=>{
  const f=await fixture(t);
  const echo=f.key.replace("s","\\u0073");
  for (const content of ['{"id":"'+echo+'"}','{"'+echo+'":1}']) {
    f.reply(res=>{res.end('{"data":['+content+']}');});
    await assert.rejects(f.registry.catalog("alpha",f.model.id),/вернул ключ/);
  }
  f.reply(res=>{res.end('{"data":[],"nested":'+"[".repeat(15000)+'"'+echo+'"' +"]".repeat(15000)+"}");});
  await assert.rejects(f.registry.catalog("alpha",f.model.id),/вернул ключ/);
});

test("a provider error is retained if the connection is still current", async t=>{
  const f=await fixture(t);
  f.reply(res=>{res.writeHead(401).end();});
  await assert.rejects(f.registry.catalog("alpha",f.model.id),/HTTP 401/);
});

for (const status of [200,401]) test("catalog after credential rotation is discarded even for HTTP "+status, async t=>{
  const f=await fixture(t);
  f.reply(res=>{
    f.registry.update("alpha",f.model.id,{revision:1,apiKey:"synthetic-replacement-value"},"admin");
    res.writeHead(status).end('{"data":[{"id":"stale"}]}');
  });
  await assert.rejects(f.registry.catalog("alpha",f.model.id),/версия изменилась/);
  assert.deepEqual(f.requests,["GET /v1/models true"]);
});
