import assert from "node:assert/strict";
import test from "node:test";
import { openRouterCatalogEntry } from "../../coordinator/src/openrouter-catalog.ts";
import { openRouterEndpoints } from "../../coordinator/src/openrouter-endpoints.ts";
import { catalogPrice, compareRoutePrices, readModelCatalog, readProviderCatalog } from "../src/lib/modelCatalog.ts";

const target={id:"example",revision:3,model:"org/model",provider:"openrouter"};
const at="2026-06-01T14:05:10.000Z";
const path="/api/v1/model-connections/example/catalog";
const headers={"content-type":"application/json","content-location":path,"x-agat-project-id":"alpha",
  "x-agat-model-revision":"3","x-agat-catalog-observed-at":at,"x-agat-catalog-partial":"false"};
const details=openRouterCatalogEntry({supported_parameters:["tools"],pricing:{request:"0",prompt:"1e-6"}},at);
const entry={id:target.model,tools:true,structured:false,openRouter:details};
const read=(data:unknown,extra={},status=200)=>readModelCatalog(
  new Response(typeof data==="string"?data:JSON.stringify(data),{headers:{...headers,...extra},status}),path,"alpha",target);

test("catalog prices preserve exact decimal USD values and scale only token rates",()=>{
  for(const [rate,perMillion,perRequest] of [
    ["0","0 $","0 $"],["0.00e-12","0 $","0 $"],["0.000000000000012300","0,0000000123 $","1,23 × 10^-14 $"],
    ["1e-6","1 $","0,000001 $"],["10.100","10100000 $","10,1 $"],["1.23E+3","1230000000 $","1230 $"],
    ["0.001234567890123456789","1234,567890123456789 $","0,001234567890123456789 $"],
    ["1e99","1 × 10^105 $","1 × 10^99 $"],["1.20e-99","1,2 × 10^-93 $","1,2 × 10^-99 $"],
  ] as const) {
    assert.equal(catalogPrice(rate),perMillion);
    assert.equal(catalogPrice(rate,"request"),perRequest);
  }
  assert.equal(catalogPrice(null),"Нет данных");
  for (const bad of ["-1","NaN","$2","001.0","1e100"," 1","1\n"]) assert.throws(()=>catalogPrice(bad));
});

test("catalog data must be complete and match the connection, project, revision and time",async ()=>{
  assert.deepEqual(await read([entry]),{...target,observedAt:at,partial:false,found:true,details});
  assert.deepEqual(await read([] ,{"x-agat-catalog-partial":"true"}),{...target,observedAt:at,partial:true,found:false});
  for (const bad of [{"x-agat-model-revision":"03"},{"x-agat-project-id":"other"},{"content-location":path+"2"},
    {"x-agat-catalog-observed-at":"2026-02-31T00:00:00.000Z"},{"x-agat-catalog-observed-at":"2026-06-01T14:05:12.000Z"},
    {"x-agat-catalog-partial":"maybe"},{"content-type":"text/html"},{"content-range":"bytes 0-1/100"}]) {
    await assert.rejects(read([entry],bad));
  }
  await assert.rejects(read([entry],{},206));
  await assert.rejects(readModelCatalog(Response.json([entry]),path,"alpha",target));
  const local=await readModelCatalog(Response.json(Array(2).fill({id:target.model,tools:false,structured:false}),{headers}),
    path,"alpha",{...target,provider:"ollama"});
  assert.equal(local.found,true);
  assert.equal(local.details,undefined);
});

test("ambiguous, malformed or unverified model data never asserts a tariff or capability",async ()=>{
  for (const data of [null,{},[entry,entry],[{...entry,tools:false}],[{...entry,openRouter:null}],[null],
    [{...entry,openRouter:{...details,contextLength:"1"}}],[{...entry,openRouter:{...details,chat:"yes"}}],
    [{...entry,openRouter:{...details,pricingUsd:{...details.pricingUsd,promptPerToken:0}}}],
    [{...entry,openRouter:{...details,topProvider:{}}}],Array(5001).fill({id:"else",tools:false,structured:false}),
    JSON.stringify([entry]).replace('"tools":true','"tools":false,"tools":true'),
    JSON.stringify([entry]).replace('"contextLength":null','"contextLength":1.2'),
  ]) await assert.rejects(read(data));
});

test("route metadata is bound to the selected provider, model, version, path and observation",async()=>{
  const upstream="vendor/region";
  const request={...target,upstream};
  const config={...request,provider:"openrouter" as const,maxTokens:100,endpoint:"https://openrouter.ai/api/v1"};
  const listing=openRouterEndpoints(config,{data:{id:target.model,endpoints:[
    {tag:upstream,status:0,model_id:"org/model-2026",service_tier:null,supported_parameters:["tools"]},
    {tag:upstream+"/priority",status:-2,service_tier:"priority",max_prompt_tokens:3072,
      max_completion_tokens:256,context_length:4096,pricing:{completion:"1e-7"}},
    {tag:"vendor/region2"},
  ]}},at);
  const body={...listing,revision:target.revision};
  const routePath=path+"/endpoints";
  const readRoutes=(data:unknown,location=routePath)=>readProviderCatalog(
    Response.json(data,{headers:{...headers,"content-location":location}}),routePath,"alpha",request);
  assert.deepEqual(await readRoutes(body),{...request,...listing});
  const full={revision:target.revision,...openRouterEndpoints(config,{data:{id:target.model,
    architecture:{input_modalities:["text"],output_modalities:["text"]},
    endpoints:[{tag:upstream,supported_parameters:["tools","tool_choice","structured_outputs","response_format"]}],
  }},at)};
  const {coverage,...legacy}=full;
  assert.deepEqual((await readRoutes(full)).coverage,{jsonSchema:"all",namedTool:"all"});
  assert.deepEqual((await readRoutes(legacy)).coverage,{jsonSchema:"unknown",namedTool:"unknown"});
  await assert.rejects(readRoutes({...body,coverage}));
  for (const bad of [null,{},false,{...coverage,jsonSchema:"none"},{...coverage,namedTool:"unknown"}]) {
    await assert.rejects(readRoutes({...full,coverage:bad}));
  }
  await assert.rejects(readRoutes(body,path));
  for (const change of [{revision:4},{upstream:"vendor"},{model:"other/model"},{partial:true},
    {observedAt:"2026-07-02T00:00:00.000Z"},{textInput:0},{routes:[...listing.routes,...listing.routes]},
    {routes:null},{routes:Array(129).fill({})}]) await assert.rejects(readRoutes({...body,...change}));
  for (const change of [{tag:"vendor/region2"},{tag:upstream+"//priority"},{match:"bad"},{match:"variant"},
    {permaslug:"bad"},{tier:"unverified"},{status:0},{status:"1.0"},{maxPromptTokens:-1},
    {contextLength:0},{capabilities:null},{pricingUsd:{}}]) {
    await assert.rejects(readRoutes({...body,routes:[{...listing.routes[0],...change}]}));
  }
});

test("OpenRouter route prices compare exact rates with integer ceilings in the outgoing units",()=>{
  const compare=(input:string|null,output:string|null,request:string|null)=>
    compareRoutePrices({promptPerToken:input,completionPerToken:output,perRequest:request},
      {inputMicros:2,outputMicros:8});
  assert.deepEqual(compare("0.000002000","80E-7","0.00e99"),{
    prompt:{limit:2,exceeds:false},completion:{limit:8,exceeds:false},request:{limit:0,exceeds:false},
  });
  assert.deepEqual(compare("2.00000000000000001e-6","0.00000799999999999999999999","1e-99"),{
    prompt:{limit:2,exceeds:true},completion:{limit:8,exceeds:false},request:{limit:0,exceeds:true},
  });
  assert.deepEqual(compare("1e-99","1e+99",null),{
    prompt:{limit:2,exceeds:false},completion:{limit:8,exceeds:true},request:{limit:0,exceeds:null},
  });
  assert.deepEqual(compare(null,null,"0"),{
    prompt:{limit:2,exceeds:null},completion:{limit:8,exceeds:null},request:{limit:0,exceeds:false},
  });
  for (const bad of ["-1","0x10","1e100","0."+"1".repeat(47)]) assert.throws(()=>compare(bad,"1","0"));
});

test("missing or invalid token tariffs never certify even a zero catalogue price",()=>{
  const price={promptPerToken:"0",completionPerToken:"0",perRequest:"0.0000001"};
  for (const tariff of [undefined,NaN,Infinity,-1,0,1.01,1_000_001]) {
    assert.deepEqual(compareRoutePrices(price,{inputMicros:tariff,outputMicros:tariff}),{
      prompt:{limit:null,exceeds:null},completion:{limit:null,exceeds:null},request:{limit:0,exceeds:true},
    });
  }
  assert.deepEqual(compareRoutePrices({...price,promptPerToken:"1",completionPerToken:"0.000001"},
    {inputMicros:1_000_000,outputMicros:1}),{
    prompt:{limit:1_000_000,exceeds:false},completion:{limit:1,exceeds:false},request:{limit:0,exceeds:true},
  });
});
