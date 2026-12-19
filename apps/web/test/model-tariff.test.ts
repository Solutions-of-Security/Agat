import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../src/lib/api.ts";
import { acceptLocalSession, expireLocalSession, setActiveProjectId, trackOidcSession } from "../src/lib/auth.ts";
import { modelEditContext } from "../src/components/model-edit-context.ts";
import { dollarsToMicros, editTariff, tariffPreview, type Connection } from "../src/components/model-tariff.ts";
import { usd } from "../src/components/model-cost.ts";

const model:Connection={
  name:"Writer",id:"one",revision:2,local:false,enabled:true,provider:"openrouter",
  model:"writer",reference:"connection:one",recipient:"writer",endpoint:"https://example.invalid",hasKey:true,
  budgetMicros:2_000_000_000,spentMicros:2000,inputMicros:1,outputMicros:3,contextWindow:4096,maxTokens:256
};

test("tariff input never rounds, silently clamps or accepts exponents",()=>{
  for (const input of ["", " 1", "-0", "-1", "+1", "1e-7", "1.0000001", "0,0000005", "2000.000001", "2,000.5", "1,"]) {
    assert.equal(dollarsToMicros(input),null,input);
  }
  assert.equal(dollarsToMicros("0"),0);
  assert.equal(dollarsToMicros("0.000001"),1);
  assert.equal(dollarsToMicros("0,000123"),123);
  assert.equal(dollarsToMicros("2000,000000"),2_000_000_000);
  assert.match(usd("9007199254740993"),/254,740993/);
  assert.equal(usd(2**53),"Нет данных");
});

test("preview and revision patch distinguish connection-only changes and the two contractual rates",()=>{
  const init=editTariff(model);
  assert.equal(tariffPreview(model,init)?.changed,false);
  assert.deepEqual(tariffPreview(model,{...init,budget:"0"})?.patch,{revision:2,budgetMicros:0});
  const preview=tariffPreview(model,{...init,output:"5",budget:"1,200001"});
  assert.equal(preview?.reservedMicros,4096+5*256);
  assert.deepEqual(preview?.patch,{revision:2,inputMicros:1,outputMicros:5,budgetMicros:1_200_001});
  for (const input of ["", "0","1.5","1e3","1000001"]) {
    assert.equal(tariffPreview(model,{...init,input}),null);
    assert.equal(tariffPreview(model,{...init,output:input}),null);
  }
  assert.equal(tariffPreview({...model,local:true},init),null);
  const agent={...model,provider:"a2a",priceMicros:1};
  const fixed=editTariff(agent);
  assert.equal(fixed.price,"0,000001");
  assert.equal(tariffPreview(agent,{...fixed,price:"0"}),null);
  const next=tariffPreview(agent,{...fixed,price:"2.003"});
  assert.equal(next?.reservedMicros,2_003_000);
  assert.deepEqual(next?.patch,{revision:2,priceMicros:2_003_000});
});

test("a tariff confirmation is invalid after a project round trip or a new session and does not retry a 401",async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"window");
  Object.defineProperty(globalThis,"window",{value:{localStorage:{getItem:()=>null}},configurable:true});
  t.after(()=>{
    setActiveProjectId("default");
    expireLocalSession();
    if(previous) Object.defineProperty(globalThis,"window",previous);
    else Reflect.deleteProperty(globalThis,"window");
  });
  let calls=0;
  const id="line", patch={revision:1,priceMicros:7}, confirmed={id,revision:2,priceMicros:7};
  let reply=()=>Response.json({error:"Authentication required"},{status:401});
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    calls++;
    assert.equal(url,"/api/v1/model-connections/line");
    assert.equal(init.method,"PATCH");
    assert.equal(init.redirect,"error");
    assert.equal(new Headers(init.headers).get("x-agat-project-id"),"alpha");
    return reply();
  });
  setActiveProjectId("alpha");
  const switchBack=modelEditContext();
  setActiveProjectId("beta");
  setActiveProjectId("alpha");
  await assert.rejects(api.reviseModelTariff(id,patch,switchBack),/Проект или сеанс/);
  const previousLogin=modelEditContext();
  acceptLocalSession({csrfToken:"fixture"});
  await assert.rejects(api.reviseModelTariff(id,patch,previousLogin),/Проект или сеанс/);
  assert.equal(calls,0);
  const check=modelEditContext();
  await assert.rejects(api.reviseModelTariff(id,patch,check),{status:401});
  assert.equal(calls,1);
  reply=()=>Response.json(confirmed,{status:206});
  await assert.rejects(api.reviseModelTariff(id,patch,check));
  for(const wrong of [{id:"other"},{priceMicros:6},{revision:3}]) {
    reply=()=>Response.json({...confirmed,...wrong});
    await assert.rejects(api.reviseModelTariff(id,patch,check),/не подтверждено/);
  }
  reply=()=>Response.json(confirmed);
  await api.reviseModelTariff(id,patch,check);
  reply=()=>{setActiveProjectId("beta");return Response.json(confirmed);};
  await assert.rejects(api.reviseModelTariff(id,patch,check),/Проект или сеанс/);
  assert.equal(calls,7);
});

test("ordinary OIDC renewal keeps the revision while replacing a signed-in session invalidates it",()=>{
  const client={authenticated:true,token:"fixture",subject:"operator",sessionId:"first",isTokenExpired:()=>false} as unknown as Parameters<typeof trackOidcSession>[0];
  let revision=0;
  const current=trackOidcSession(client,()=>revision++);
  client.token="renewed";
  client.onAuthRefreshSuccess?.();
  assert.equal(current.active(),true);
  assert.equal(revision,0);
  Object.assign(client,{sessionId:"second"});
  client.onAuthSuccess?.();
  assert.equal(revision,1);
  client.onAuthLogout?.();
  assert.equal(revision,2);
  assert.equal(current.active(),false);
  // Explicit logout invalidates a pending edit before the identity provider
  // redirects. Even if the redirect fails, the old edit stays invalid.
  current.update();
  assert.equal(revision,3);
  current.end();
  assert.equal(revision,4);
  assert.equal(current.active(),false);
  current.update();
  assert.equal(current.active(),true);
  assert.equal(revision,5);
});
