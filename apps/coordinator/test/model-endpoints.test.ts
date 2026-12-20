import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import { openRouterEndpoints, openRouterEndpointsPath } from "../src/openrouter-endpoints.js";
import type { ProviderConfig } from "../src/model-providers.js";
import { setModelPolicy } from "../src/model-transfer-policy.js";
import { programmaticFixture } from "./helpers/programmatic-access.js";

const router:ProviderConfig={provider:"openrouter",endpoint:"https://openrouter.ai/api/v1",
  model:"org/model:free",maxTokens:300,upstream:"vendor"};
const at="2026-01-02T03:04:05.000Z";
const base={tag:"vendor",model_id:router.model,provider_name:"Display label",service_tier:null,
  context_length:16384,max_prompt_tokens:8192,max_completion_tokens:2048,status:0,
  supported_parameters:["tools","tool_choice","response_format"],pricing:{prompt:"0.000001200",request:"0.4"}};
const listing=(...endpoints:unknown[])=>({data:{id:router.model,architecture:{input_modalities:["text"],
  output_modalities:["text"]},endpoints}});

test("a saved OpenRouter model can address only its own endpoint listing",()=>{
  assert.equal(openRouterEndpointsPath(router),"/models/org/model%3Afree/endpoints");
  for (const model of ["model","org/","/model","org/../model","./model","org/..","org/other/model",
    "org/model?other","org/model#skip","org/%2f","org/model\\other","org/name "]) {
    assert.throws(()=>openRouterEndpointsPath({...router,model}));
  }
  for (const upstream of ["vendor/","vendor//us","vendor/..","vendor?x","vendor/home/./fast"]) {
    assert.throws(()=>openRouterEndpointsPath({...router,upstream}));
  }
  assert.throws(()=>openRouterEndpointsPath({...router,provider:"openai-compatible"}));
  assert.throws(()=>openRouterEndpointsPath({...router,endpoint:router.endpoint+"/other"}));
});

test("OpenRouter tags select exact routes and descendant variants with independent pricing and capabilities",()=>{
  const data=listing(base,{tag:"vendor/us",status:-1,service_tier:"priority",pricing:{prompt:"0"}},
    {tag:"vendor/us/fast",supported_parameters:[]},{tag:"other",provider_name:"vendor"},
    {tag:"vendor2"},{tag:"vendor/us2"},{tag:"vendor-eu"},{tag:"vendor-pro/us"});
  const result=openRouterEndpoints(router,data,at);
  assert.deepEqual(result.routes.map(r=>[r.tag,r.match]),[
    ["vendor","exact"],["vendor/us","variant"],["vendor/us/fast","variant"],["vendor/us2","variant"],
  ]);
  assert.deepEqual(result.routes[0],{tag:"vendor",permaslug:router.model,match:"exact",tier:"standard",status:"0",
    contextLength:16384,maxPromptTokens:8192,maxCompletionTokens:2048,
    capabilities:{tools:true,toolChoice:true,structuredOutputs:false,responseFormat:true},
    pricingUsd:{promptPerToken:"0.000001200",completionPerToken:null,perRequest:"0.4",cachedInputPerToken:null,
      cacheWritePerToken:null,reasoningPerToken:null,conditional:null}});
  assert.equal(result.partial,false);
  assert.equal(result.observedAt,at);
  assert.equal(result.textInput,true);
  assert.equal(result.textOutput,true);
  const region=openRouterEndpoints({...router,upstream:"vendor/us"},data);
  assert.deepEqual(region.routes.map(r=>r.tag),["vendor/us","vendor/us/fast"]);
  assert.equal(region.routes[0]!.tier,"priority");
  assert.equal(region.routes[0]!.status,"-1");
  assert.equal(region.routes[0]!.pricingUsd.promptPerToken,"0");
  assert.equal(region.routes[0]!.capabilities.tools,null);
  assert.equal(region.routes[0]!.contextLength,null);
  assert.equal(region.routes[1]!.capabilities.tools,false);
  assert.equal(region.routes[1]!.tier,null);
  assert.equal(JSON.stringify(result).includes("Display label"),false);
});

test("ambiguous or unrelated catalogs cannot confirm a route and skipped entries are flagged",()=>{
  assert.throws(()=>openRouterEndpoints(router,listing(base,base)),/неоднозначные/);
  const alias=openRouterEndpoints(router,listing({...base,model_id:"org/model-2026-01-01"}));
  assert.equal(alias.model,router.model);
  assert.equal(alias.routes[0]!.permaslug,"org/model-2026-01-01");
  for (const model_id of [null,"wrong","../model","org/some text",42]) {
    assert.equal(openRouterEndpoints(router,listing({...base,model_id})).routes[0]!.permaslug,null);
  }
  assert.throws(()=>openRouterEndpoints(router,{data:{...listing(base).data,id:"org/different"}}));
  assert.throws(()=>openRouterEndpoints(router,{data:{id:router.model}}));
  assert.equal(openRouterEndpoints(router,listing({tag:"vendor//a"},null,{},base)).partial,true);
  assert.equal(openRouterEndpoints(router,listing({tag:"vendor2"})).routes.length,0);
  assert.equal(openRouterEndpoints(router,{...listing(),has_more:true}).partial,true);
  const many=openRouterEndpoints(router,listing(...Array.from({length:129},(_,i)=>({tag:"vendor/"+i}))));
  assert.equal(many.routes.length,128);
  assert.equal(many.partial,true);
});

async function fixture(t:TestContext) {
  const f=await programmaticFixture({modelEndpoint:router.endpoint});
  const registry=f.store.modelConnections;
  const key="synthetic-openrouter-fixture-key";
  const model=registry.create("alpha",{...router,name:"Writer",apiKey:key,
    inputMicros:1,outputMicros:3,budgetMicros:1000},"admin");
  const path="/model-connections/"+model.id+"/catalog/endpoints";
  const requests:unknown[]=[];
  t.after(async ()=>{
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await f.cleanup();
  });
  const state={onLookup:()=>{},onResponse:()=>{},status:200,body:JSON.stringify(listing(base))};
  t.mock.method(dns,"lookup",async (hostname:string)=>{
    assert.equal(hostname,"openrouter.ai");
    state.onLookup();
    return [{address:"2001:4860:abcd::1",family:6}];
  });
  t.mock.method(https,"request",(options:https.RequestOptions,callback:(response:EventEmitter)=>void)=>{
    const headers=options.headers as Record<string,string>;
    requests.push({sni:options.servername,host:headers.host,method:options.method,path:options.path,
      authorization:headers.authorization==="Bearer "+key});
    return Object.assign(new EventEmitter(),{
      setTimeout(){}, write(){throw new Error("unexpected generation");},
      end(){
        const response=Object.assign(new EventEmitter(),{statusCode:state.status,headers:{}});
        callback(response);
        queueMicrotask(()=>{
          state.onResponse();
          response.emit("data",Buffer.from(state.body));
          response.emit("end");
        });
      },
    });
  });
  syncBuiltinESMExports();
  const admin=f.token("admin");
  return {registry,model,path,requests,state,key,store:f.store,
    post:(query="?revision=1",actor=admin)=>f.api(actor,path+query,"POST"),viewer:f.token("viewer")};
}

test("admin route check uses one GET with no model call, per-project policy and an exact revision",async t=>{
  const f=await fixture(t);
  const before=f.registry.summary("alpha");
  assert.equal((await f.post("?revision=1",f.viewer)).status,403);
  assert.equal((await f.post("?revision=2")).status,409);
  for(const query of ["","?revision=-1","?revision=1&revision=1","?revision=1&provider=other"]) {
    assert.equal((await f.post(query)).status,400);
  }
  assert.equal(f.requests.length,0);
  const response=await f.post();
  assert.equal(response.status,200);
  const observedAt=response.headers.get("x-agat-catalog-observed-at")!;
  assert.equal(response.headers.get("x-agat-project-id"),"alpha");
  assert.equal(response.headers.get("x-agat-model-revision"),"1");
  assert.equal(response.headers.get("content-location"),"/api/v1"+f.path);
  assert.equal(response.headers.get("x-agat-catalog-partial"),"false");
  assert.equal(new Date(observedAt).toISOString(),observedAt);
  assert.deepEqual(await response.json(),{revision:1,...openRouterEndpoints(router,listing(base),observedAt)});
  assert.deepEqual(f.requests,[{sni:"openrouter.ai",host:"openrouter.ai",method:"GET",
    path:"/api/v1/models/org/model%3Afree/endpoints",authorization:true}]);
  assert.deepEqual(f.registry.summary("alpha"),before);
  setModelPolicy(f.store,"alpha","admin",{enabled:false,revision:0});
  assert.equal((await f.post()).status,403);
  assert.equal(f.requests.length,1);
});

test("revocation during lookup stops the endpoint request before transfer",async t=>{
  const f=await fixture(t);
  f.state.onLookup=()=>{setModelPolicy(f.store,"alpha","admin",{enabled:false,revision:0});};
  await assert.rejects(f.registry.endpointSnapshot("alpha",f.model.id,1),/запрещена/);
  assert.equal(f.requests.length,0);
});

test("endpoint replies drop reflected credentials and late failures for an obsolete key",async t=>{
  const f=await fixture(t);
  f.state.body=JSON.stringify(listing({...base,name:f.key})).replace(f.key,"\\u0073"+f.key.slice(1));
  await assert.rejects(f.registry.endpointSnapshot("alpha",f.model.id,1),/вернул ключ/);
  f.state.status=401;
  f.state.onResponse=()=>{f.registry.update("alpha",f.model.id,{revision:1,apiKey:"synthetic-rotation"},"admin");};
  await assert.rejects(f.registry.endpointSnapshot("alpha",f.model.id,1),/изменилась/);
  assert.equal(f.requests.length,2);
});
