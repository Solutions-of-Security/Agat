import assert from "node:assert/strict";
import test from "node:test";
import { openRouterCatalogEntry } from "../../coordinator/src/openrouter-catalog.ts";
import { catalogPrice, readModelCatalog } from "../src/lib/modelCatalog.ts";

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
