import assert from "node:assert/strict";
import {createServer,request} from "node:http";
import {test,type TestContext} from "node:test";
import {requestFor,sha} from "../../../scripts/lib/report-comparison-cases.js";
import {models,study,studyCases} from "../../../scripts/lib/report-profile-study.js";
import {close,listen} from "./helpers/programmatic-access.js";
import {rulesAdapter} from "./report-study-profiles.js";
import {studyMeter} from "./report-study-meter.js";
import type {KnowledgeSource} from "../src/types.js";

const input = requestFor(studyCases().tasks[0]!);
const chat = {model:models[0].name,stream:false,messages:[{role:"user",content:input}],
  temperature:0.2,max_tokens:4096};
const query = {model:"embeddinggemma",input:[input]};
const metrics = {prompt_tokens:40,completion_tokens:12,total_tokens:52};

async function fixture(t:TestContext,response:Record<string,unknown>={usage:metrics},code=200) {
  let clock = 5000;
  const calls:string[] = [];
  let embedStatus = 200, embedName = "embeddinggemma";
  let stopAt = Number.POSITIVE_INFINITY;
  const provider = createServer((req,res)=>{
    calls.push(req.headers.authorization ?? req.url!);
    const embedding = req.url==="/v1/embeddings";
    res.writeHead(embedding ? embedStatus : code,{"Content-Type":"application/json","Location":"/unexpected"});
    res.end(JSON.stringify(embedding ? {model:embedName} : {model:chat.model,...response}));
  });
  const origin = await listen(provider);
  t.after(()=>close(provider));
  const gate = studyMeter(Number(new URL(origin).port),()=>--stopAt<=0 ? clock+study.timeMs : clock);
  const address = await listen(gate.server);
  t.after(()=>close(gate.server));
  const send = (what:unknown,path="chat/completions",key:string=gate.key) =>
    fetch(address+"/v1/"+path,{method:"POST",headers:{Authorization:"Bearer "+key},
      body:typeof what==="string" ? what : JSON.stringify(what)});
  return {gate,calls,send,expire:()=>{clock+=study.timeMs;},expiresAtDispatch:()=>{stopAt=2;},
    failEmbedding:()=>{embedStatus=500;},changeEmbedding:()=>{embedName="other";}};
}

test("only embeddings are permitted during setup, with separate task caps and no forwarded authorization",async t=>{
  const {gate,calls,send} = await fixture(t);
  assert.equal((await send(query,"embeddings","other")).ok,false);
  assert.ok((await send({...query,input:["x","y"]},"embeddings")).ok);
  gate.begin("chain",input,()=>[]);
  assert.throws(()=>gate.begin("team",input,()=>[]));
  for (let i=0;i<3;i++) {
    assert.ok((await send(query,"embeddings")).ok);
    assert.ok((await send(chat)).ok);
  }
  assert.equal((await send(chat)).ok,false);
  assert.equal((await send(query,"embeddings")).ok,false);
  assert.deepEqual(gate.finish(),{searches:3,generations:3,ruleCalls:0,inputTokens:120,outputTokens:36,problem:"budget"});
  assert.equal(calls.length,7);
  assert.deepEqual([...new Set(calls)],["/v1/embeddings","/v1/chat/completions"]);
  gate.begin("team",input,()=>[]);
  for (let i=0;i<3;i++) assert.ok((await send(query,"embeddings")).ok);
  assert.equal((await send(query,"embeddings")).ok,false);
  assert.equal(gate.finish().problem,"budget");
  assert.equal(calls.length,10);
  assert.throws(()=>gate.finish());
});

test("deadline and missing, conflicting or oversized usage do not authorize another call",async t=>{
  for (const [response,code,problem] of [
    [{usage:{...metrics,total_tokens:900}},200,"usage"],
    [{usage:{...metrics,input_tokens:888,output_tokens:777}},200,"usage"],
    [{usage:{...metrics,completion_tokens:4097,total_tokens:4137}},200,"budget"],
    [{usage:{...metrics,prompt_tokens:30000,total_tokens:30012}},200,"budget"],
    [{},200,"usage"],[{},307,"provider"],[{},500,"provider"],
  ] as const) {
    const {gate,calls,send} = await fixture(t,response,code);
    gate.begin("single",input,()=>[]);
    assert.ok((await send(query,"embeddings")).ok);
    assert.equal((await send(chat)).ok,false);
    assert.equal((await send(chat)).ok,false);
    const observed=gate.finish();
    assert.equal(observed.problem,problem);
    assert.equal(observed.generations,1);
    if (problem!=="budget") assert.equal(observed.outputTokens,null);
    assert.deepEqual(calls,["/v1/embeddings","/v1/chat/completions"]);
  }
  const {gate,calls,send,expire} = await fixture(t);
  gate.begin("single",input,()=>[]);
  expire();
  assert.equal((await send(chat)).ok,false);
  assert.equal(gate.finish().problem,"timeout");
  assert.deepEqual(calls,[]);
});

test("unexpected models, tool requests and ambiguous bodies halt the series before forwarding",async t=>{
  for (const body of [{...chat,model:rulesAdapter},{...chat,tools:[]},{...chat,messages:[{role:"tool",content:"x"}]},
    {...chat,messages:[{role:"system",content:input},{role:"user",content:"other"}]},
    {...chat,stream:true},JSON.stringify(chat).replace('{"model"','{"model":"other","model"')]) {
    const {gate,calls,send} = await fixture(t);
    gate.begin("single",input,()=>[]);
    assert.ok((await send(query,"embeddings")).ok);
    assert.equal((await send(body)).ok,false);
    assert.throws(()=>gate.finish());
    assert.deepEqual(calls,["/v1/embeddings"]);
  }
  for (const port of [0,1023,1024.5,65536,NaN]) assert.throws(()=>studyMeter(port));
});

test("a rules turn reads only the current input and returned chunks and never reaches the model",async t=>{
  const {gate,calls,send} = await fixture(t);
  const sources = ["one","two","three"].map((content,i)=>({content,marker:"K"+(i+1),
    retrievalId:"r",provenance:{chunkSha256:sha(content),documentName:"study.csv"}} as KnowledgeSource));
  const text = input+"\n"+sources.map(s=>"["+s.marker+"] study.csv\n"+s.content).join("\n\n");
  const request = {...chat,model:rulesAdapter,messages:[{role:"user",content:text}]};
  gate.begin("rules",input,()=>sources);
  assert.ok((await send(query,"embeddings")).ok);
  const reply = await send(request);
  assert.ok(reply.ok);
  const data = await reply.json() as {choices:Array<{message:{content:string}}>};
  assert.equal(JSON.parse(data.choices[0]!.message.content).status,"insufficient");
  assert.deepEqual(gate.finish(),{searches:1,generations:0,ruleCalls:1,inputTokens:0,outputTokens:0,problem:null});
  gate.begin("rules",input,()=>sources.slice(0,2));
  assert.ok((await send(query,"embeddings")).ok);
  assert.ok((await send({...request,messages:[{role:"user",content:text.split("\n\n[K3]")[0]}]})).ok);
  assert.equal(gate.finish().problem,null);
  gate.begin("rules",input,()=>sources);
  assert.ok((await send(query,"embeddings")).ok);
  const extra = await fixture(t);
  extra.gate.begin("rules",input,()=>sources);
  assert.ok((await extra.send(query,"embeddings")).ok);
  const injection = text.replace("study.csv\n","study.csv\nother text\n");
  assert.equal((await extra.send({...request,messages:[{role:"user",content:injection}]})).ok,false);
  assert.throws(()=>extra.gate.finish());
  const changed = text.replace("[K1]","[X]").replace("[K2]","[K1]").replace("[X]","[K2]");
  assert.equal((await send({...request,messages:[{role:"user",content:changed}]})).ok,false);
  assert.throws(()=>gate.finish());
  assert.deepEqual(calls,["/v1/embeddings","/v1/embeddings","/v1/embeddings"]);
});

test("the same original query must reach every stage and extra inference is refused",async t=>{
  const {gate,calls,send} = await fixture(t);
  gate.begin("chain",input,()=>[]);
  assert.ok((await send(query,"embeddings")).ok);
  assert.equal((await send({...query,input:[input+"\\nprevious answer"]},"embeddings")).ok,false);
  assert.throws(()=>gate.finish());
  assert.deepEqual(calls,["/v1/embeddings"]);
});

test("blocked local requests never spend calls or overwrite confirmed usage",async t=>{
  const a = await fixture(t);
  a.gate.begin("chain",input,()=>[]);
  assert.ok((await a.send(query,"embeddings")).ok);
  a.expiresAtDispatch();
  assert.equal((await a.send(chat)).ok,false);
  assert.deepEqual(a.gate.finish(),{searches:1,generations:0,ruleCalls:0,inputTokens:0,outputTokens:0,problem:"timeout"});
  assert.deepEqual(a.calls,["/v1/embeddings"]);
  const b = await fixture(t);
  b.gate.begin("chain",input,()=>[]);
  assert.ok((await b.send(query,"embeddings")).ok);
  assert.ok((await b.send(chat)).ok);
  b.failEmbedding();
  assert.equal((await b.send(query,"embeddings")).ok,false);
  assert.equal((await b.send(chat)).ok,false);
  assert.deepEqual(b.gate.finish(),{searches:2,generations:1,ruleCalls:0,inputTokens:40,outputTokens:12,problem:"provider"});
});

test("a different model in either response invalidates the whole series",async t=>{
  for (const kind of ["chat","embedding"]) {
    const f = await fixture(t,{model:"other",usage:metrics});
    f.gate.begin("single",input,()=>[]);
    if (kind==="embedding") f.changeEmbedding();
    assert.equal((await f.send(query,"embeddings")).ok,kind==="chat");
    if (kind==="chat") assert.equal((await f.send(chat)).ok,false);
    assert.throws(()=>f.gate.finish());
  }
});

test("consistent complete usage aliases or a derivable paired total keep the full count",async t=>{
  for (const usage of [{prompt_tokens:40,completion_tokens:12},{input_tokens:40,total_tokens:52},
      {output_tokens:12,total_tokens:52},{prompt_tokens:40,output_tokens:12}]) {
    const f = await fixture(t,{usage});
    assert.ok((await f.send(query,"embeddings")).ok);
    f.gate.begin("single",input,()=>[]);
    assert.ok((await f.send(query,"embeddings")).ok);
    assert.ok((await f.send(chat)).ok);
    assert.equal(f.gate.setupRequests(),1);
    assert.deepEqual(f.gate.finish(),{searches:1,generations:1,ruleCalls:0,inputTokens:40,outputTokens:12,problem:null});
  }
});

test("a local failure or cap never hides an unexpected model or tool",async t=>{
  for (const body of [{...chat,max_tokens:5000,model:"other"},{...chat,tools:[]}]) {
    const f = await fixture(t);
    f.gate.begin("single",input,()=>[]);
    if ("tools" in body) f.failEmbedding();
    await f.send(query,"embeddings");
    assert.equal((await f.send(body)).ok,false);
    assert.throws(()=>f.gate.finish());
  }
});

test("malformed JSON after a provider error still invalidates the series",async t=>{
  const f = await fixture(t);
  f.gate.begin("single",input,()=>[]);
  f.failEmbedding();
  assert.equal((await f.send(query,"embeddings")).ok,false);
  assert.equal((await f.send('{"model":"one","model":"other"}')).ok,false);
  assert.throws(()=>f.gate.finish());
});

test("a cancelled attempt settles the outstanding model request before admitting another task",async t=>{
  let received!:()=>void;
  const pending = new Promise<void>(resolve=>{received=resolve;});
  const provider = createServer((req,res)=>{
    if (req.url==="/v1/embeddings") res.end(JSON.stringify({model:query.model}));
    else received();
  });
  const origin = await listen(provider);
  t.after(()=>close(provider));
  const gate = studyMeter(Number(new URL(origin).port));
  const address = await listen(gate.server);
  t.after(()=>close(gate.server));
  const post = (path:string,body:unknown)=>fetch(address+"/v1/"+path,{method:"POST",
    headers:{Authorization:"Bearer "+gate.key},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
  gate.begin("single",input,()=>[]);
  assert.ok((await post("embeddings",query)).ok);
  const waiting = post("chat/completions",chat);
  await pending;
  assert.throws(()=>gate.finish());
  await gate.settle();
  assert.equal((await waiting).ok,false);
  assert.deepEqual(gate.finish(),{problem:"timeout",searches:1,generations:1,ruleCalls:0,inputTokens:null,outputTokens:null});
  gate.begin("rules",input,()=>[]);
  assert.ok((await post("embeddings",query)).ok);
  assert.equal(gate.finish().generations,0);
});

test("cancelling a partial upload releases the worker even if the sender never ends the body",{timeout:5000},async t=>{
  const {gate,calls} = await fixture(t);
  const a=gate.server.address();
  assert.ok(a && typeof a!=="string");
  const received = new Promise<void>(resolve=>gate.server.once("request",()=>resolve()));
  gate.begin("chain",input,()=>[]);
  const partial = request({host:"127.0.0.1",port:a.port,path:"/v1/embeddings",method:"POST",
    headers:{Authorization:"Bearer "+gate.key}});
  partial.on("error",()=>{});
  t.after(()=>{partial.destroy();});
  partial.write('{"model":');
  await received;
  await gate.settle();
  assert.equal(gate.finish().problem,"timeout");
  assert.deepEqual(calls,[]);
});
