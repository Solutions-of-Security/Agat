import {randomUUID} from "node:crypto";
import {createServer, type IncomingMessage} from "node:http";
import {models,study,type Arm} from "../../../scripts/lib/report-profile-study.js";
import {parseStrictJson} from "../src/strict-json.js";
import type {KnowledgeSource} from "../src/types.js";
import {rulesAdapter} from "./report-study-profiles.js";
import {tableRulesDraft} from "./report-table-rules.js";

type Row = Record<string,unknown>;
type Problem = "budget" | "provider" | "usage" | "unsupported" | "timeout";
type SourceReader = () => readonly KnowledgeSource[];
interface Meter {
  generations:number;
  searches:number;
  ruleCalls:number;
  inputTokens:number|null;
  outputTokens:number|null;
  problem:Problem|null;
}
interface Active {
  arm:Arm;
  input:string;
  sources:SourceReader;
  until:number;
  meter:Meter;
}

function record(value:unknown):value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function count(value:unknown):value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function only(row:Row,names:string[]) {
  return Object.keys(row).every(key => names.includes(key));
}
async function payload(request:IncomingMessage) {
  const chunks:Buffer[] = [];
  let bytes = 0;
  for await (const piece of request) {
    bytes += piece.length;
    if (bytes > 512*1024) throw Error("Request exceeds the local fixture bound");
    chunks.push(piece);
  }
  return parseStrictJson(Buffer.concat(chunks));
}

const chat = "/v1/chat/completions", embed = "/v1/embeddings";

// A private per-worker loopback relay, not part of the coordinator. Count
// requests before dispatch (including failed calls). The local rules adapter
// never forwards its input. Never forward authorization, URLs or headers.
export function studyMeter(port:number,now=()=>performance.now()) {
  if (!Number.isInteger(port) || port<1024 || port>65535) throw Error("Expected a local model port");
  const origin = "http://127.0.0.1:"+port;
  const key = randomUUID();
  let active:Active|undefined, busy = false, indexing = true, invalid = false;
  let indexRequests = 0;
  let inFlight:AbortController|undefined;
  let settled = Promise.resolve();
  function violation():never {
    invalid = true;
    throw Error("Unexpected model request during the private study");
  }
  function fail(problem:Problem):never {
    if (!active) return violation();
    active.meter.problem ??= problem;
    throw Error(problem);
  }
  function ensure(condition:unknown):asserts condition {
    if (!condition) violation();
  }
  function readUsage(value:unknown,current:Active,limit:number) {
    const m = current.meter;
    if (!record(value)) fail("usage");
    const {input_tokens,output_tokens,prompt_tokens,completion_tokens,total_tokens:total} = value;
    if (![input_tokens,output_tokens,prompt_tokens,completion_tokens,total].every(n=>n==null || count(n)) ||
        (input_tokens!=null && prompt_tokens!=null && input_tokens!==prompt_tokens) ||
        (output_tokens!=null && completion_tokens!=null && output_tokens!==completion_tokens)) fail("usage");
    let input = prompt_tokens ?? input_tokens, output = completion_tokens ?? output_tokens;
    if (input==null && count(total) && count(output)) input = total-output;
    if (output==null && count(total) && count(input)) output = total-input;
    if (!count(input) || !count(output) || (total!=null && total!==input+output)) fail("usage");
    m.inputTokens = (m.inputTokens ?? 0)+input;
    m.outputTokens = (m.outputTokens ?? 0)+output;
    return input+limit<=study.contextWindow && output<=limit;
  }
  async function dispatch(path:string,body:unknown,disconnected:AbortSignal) {
    const a = active;
    ensure(record(body) && !invalid && (a || (indexing && path===embed)));
    const left = () => a ? Math.ceil(a.until-now()) : 60_000;
    let outputLimit = 0;
    if (path === embed) {
      ensure(only(body,["model","input"]) && body.model === "embeddinggemma" && Array.isArray(body.input)
        && body.input.length>0 && body.input.length<=(a ? 1 : 32)
        && body.input.every(v=>typeof v === "string" && v.length>0));
      if (a) {
        ensure(body.input[0]===a.input && Buffer.byteLength(a.input)<=study.embeddingRequestBytes);
        if (a.meter.problem) fail(a.meter.problem);
        if (a.meter.searches >= study.embeddingRequests) fail("budget");
      }
    } else {
      ensure(path === chat && a && only(body,["model","messages","max_tokens","temperature","stream"])
        && body.temperature === study.temperature && body.stream === false
        && Array.isArray(body.messages) && body.messages.length>0
        && body.messages.every(m=>record(m) && only(m,["role","content"]) &&
          (m.role==="system" || m.role==="user" || m.role==="assistant") && typeof m.content==="string"));
      ensure(count(body.max_tokens) && body.max_tokens>0);
      ensure(body.model === (a.arm==="rules" ? rulesAdapter : models[0].name));
      ensure(body.messages.some(m=>m.role==="user" && m.content.includes(a.input)));
      if (a.meter.problem) fail(a.meter.problem);
      if (left()<=0) fail("timeout");
      ensure(a.meter.searches>0);
      if (body.max_tokens>study.maxOutputTokens) fail("budget");
      outputLimit = body.max_tokens;
      if (a.arm === "rules") {
        if (a.meter.ruleCalls) fail("budget");
        a.meter.ruleCalls++;
        const sources = a.sources();
        const users = body.messages.filter(m=>m.role==="user");
        ensure(users.length===1 && users[0].content.includes(a.input));
        const text:string = users[0].content;
        const marks = [...text.matchAll(/^\[(K[1-9][0-9]*)\] /gm)];
        ensure(sources.length<=study.collection.topK && marks.length===sources.length);
        if (!sources.length) fail("unsupported");
        ensure(sources.every((s,i)=>{
          const next = marks[i+1];
          const part = text.slice(marks[i]!.index,next ? next.index-2 : undefined);
          const p = s.provenance;
          const label = "["+s.marker+"] "+p.documentName+(p.sourceUri ? " · "+p.sourceUri : "");
          // The worker moves the common extraction notice above the
          // headings for two or more chunks of this single CSV revision.
          const notice = sources.length===1 && p.extraction ? part.split("\n",2)[1] : undefined;
          const header = notice?.startsWith("Ограничения источника: ") ? label+"\n"+notice : label;
          return s.retrievalId && s.retrievalId===sources[0]!.retrievalId &&
            s.marker===marks[i]![1] && s.content && part===header+"\n"+s.content;
        }));
        const draft = tableRulesDraft(a.input,sources);
        if (!draft) fail("unsupported");
        if (left()<=0) fail("timeout");
        return Buffer.from(JSON.stringify({choices:[{finish_reason:"stop",message:{
          role:"assistant",content:JSON.stringify(draft)}}]}));
      }
      if (a.meter.generations >= study.calls) fail("budget");
    }
    const time = left();
    if (time<=0) fail("timeout");
    if (disconnected.aborted) fail("timeout");
    const signal = AbortSignal.any([AbortSignal.timeout(time),disconnected]);
    // Only a dispatched generation can make the token total unknown.
    let outstanding = false;
    if (a && path === chat) {
      a.meter.generations++;
      outstanding = true;
    } else if (a) a.meter.searches++;
    else indexRequests++;
    try {
      const response = await fetch(origin+path,{method:"POST",signal,redirect:"error",
        headers:{"content-type":"application/json"},body:JSON.stringify(body)});
      if (!response.ok) {
        await response.body?.cancel();
        fail("provider");
      }
      const chunks:Buffer[] = [];
      let length = 0;
      if (!response.body) fail("provider");
      for await (const chunk of response.body) {
        length += chunk.byteLength;
        if (length>4*1024*1024) fail("provider");
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      const result = parseStrictJson(bytes);
      if (!record(result)) fail("provider");
      ensure(result.model===body.model || (path===embed && result.model===models[1].name));
      if (a && path===chat) {
        const fits = readUsage(result.usage,a,outputLimit);
        outstanding = false;
        if (!fits) fail("budget");
      }
      if (left()<=0) fail("timeout");
      return bytes;
    } catch {
      if (a && outstanding) a.meter.inputTokens = a.meter.outputTokens = null;
      return fail(signal.aborted || left()<=0 ? "timeout" : "provider");
    }
  }

  const server = createServer(async (req,res) => {
    const reject = () => {res.writeHead(400,{"Connection":"close"});res.end();};
    if (req.headers.authorization !== "Bearer "+key) return reject();
    if (busy || req.method !== "POST" || (req.url !== chat && req.url !== embed)) {
      invalid = true;
      return reject();
    }
    busy = true;
    const controller = inFlight = new AbortController();
    let complete!:()=>void;
    settled = new Promise<void>(resolve=>{complete=resolve;});
    res.once("close",()=>{if (!res.writableEnded) controller.abort();});
    try {
      const interrupt = ()=>req.destroy();
      controller.signal.addEventListener("abort",interrupt,{once:true});
      const body = await payload(req).catch(()=>{
        if (controller.signal.aborted) fail("timeout");
        return violation();
      });
      controller.signal.removeEventListener("abort",interrupt);
      const bytes = await dispatch(req.url,body,controller.signal);
      res.writeHead(200,{"Content-Type":"application/json"});
      res.end(bytes);
    } catch {
      if (!active?.meter.problem) invalid = true;
      reject();
    } finally { busy = false; inFlight = undefined; complete(); }
  });

  function check() {
    if (busy || invalid) throw Error("Unfinished or unexpected study request");
  }
  return {server,key,check,setupRequests:()=>indexRequests,
    begin(arm:Arm,input:string,sources:SourceReader) {
      check();
      if (active) throw Error("Finish the previous attempt first");
      indexing = false;
      active = {arm,input,sources,until:now()+study.timeMs,
        meter:{generations:0,searches:0,ruleCalls:0,inputTokens:0,outputTokens:0,problem:null}};
    },
    async settle() {
      // If a worker gave up first, cancel its request before taking the
      // final reading. Never attribute a late reply to the next task.
      if (busy) {
        inFlight?.abort();
        await settled;
      }
      check();
    },
    finish(elapsedMs?:number):Meter {
      check();
      if (!active) throw Error("No active attempt");
      const {meter,until} = active;
      if (elapsedMs===undefined ? now()>until : elapsedMs>study.timeMs) meter.problem ??= "timeout";
      active = undefined;
      return {...meter};
    },
  };
}
