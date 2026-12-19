import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {sha} from "../../../scripts/lib/report-comparison-cases.js";
import {models,study} from "../../../scripts/lib/report-profile-study.js";
import {parseStrictJson} from "../src/strict-json.js";

export function studyCode() {
  const files = ["./integration/report-study-ollama.test.ts","./integration/report_study_worker.py",
    "./report-study-runtime.ts","./report-study-profiles.ts","./report-study-meter.ts","./report-study-lab.ts",
    "./report-study-observation.ts","./report-table-rules.ts","./report-table-pair.ts","./report-trial-validation.ts",
    "../src/business-contracts.ts","../src/business-report-table.ts","../src/knowledge-tables.ts",
    "../src/knowledge-attempts.ts","../src/knowledge-ranking.ts","../src/strict-json.ts",
    "../src/process-engine.ts","../src/process-expressions.ts",
    "../../../package-lock.json","../../../workers/requirements.txt",
    "../src/knowledge-table-ranking.ts","../src/process-packs.ts","../src/database.ts","../src/server.ts",
    "../../../workers/agat_worker.py","../../../workers/model_budget.py","../../../workers/embedding_http.py",
    "../../../scripts/lib/report-comparison-answer.ts","../../../scripts/lib/report-comparison-literals.mjs",
    "../../../scripts/lib/report-profile-study.ts","../../../scripts/lib/report-comparison-cases.ts"];
  return sha(JSON.stringify(files.map(file=>[file,sha(readFileSync(new URL(file,import.meta.url)))])));
}

export function studyWorkerVersions() {
  const source = "import importlib.metadata as m,platform; print(platform.python_version(),m.version('langgraph'))";
  const versions = execFileSync("python3",["-I","-B","-c",source],
    {encoding:"utf8",env:{PATH:process.env.PATH},timeout:10_000}).trim();
  assert.match(versions,/^\d+\.\d+\.\d+ \d+\.\d+\.\d+$/);
  const [python,langgraph] = versions.split(" ") as [string,string];
  return {python,langgraph};
}

// The caller provides a port for a disposable, offline Ollama instance.
// Never follow redirects or accept URLs, user prompts or arbitrary models.
export function studyRuntime(port:number,request=fetch) {
  assert.ok(Number.isInteger(port) && port>=1024 && port<=65535);
  const origin = "http://127.0.0.1:"+port;
  const model = models[0].name;
  async function call(path:string,body?:object) {
    const response = await request(origin+path,{method:body ? "POST" : "GET",
      ...(body ? {body:JSON.stringify(body),headers:{"content-type":"application/json"}} : {}),
      redirect:"error",signal:AbortSignal.timeout(body ? 120_000 : 10_000)});
    assert.equal(response.ok,true);
    return parseStrictJson(new Uint8Array(await response.arrayBuffer())) as Record<string,unknown>;
  }
  async function inventory() {
    const {models:available} = await call("/api/tags");
    assert.ok(Array.isArray(available));
    for (const target of models) {
      const found:Record<string,unknown>[] = available.filter(v=>v.name===target.name);
      assert.equal(found.length,1);
      assert.equal(found[0]!.digest,target.digest);
    }
    const {version} = await call("/api/version");
    assert.ok(typeof version==="string" && /^\d+\.\d+\.\d+$/.test(version));
    return version;
  }
  async function verifyWindow(requireEmbedding=true) {
    const {models:loaded} = await call("/api/ps");
    assert.ok(Array.isArray(loaded));
    const active = loaded.filter(v=>v.name===model);
    assert.equal(active.length,1,"Expected exactly one resident model");
    assert.equal(active[0].digest,models[0].digest);
    assert.equal(active[0].context_length,study.contextWindow,"Active context differs from the plan");
    const embedding = loaded.filter(v=>v.name==="embeddinggemma" || v.name===models[1].name);
    if (requireEmbedding || embedding.length) {
      assert.equal(embedding.length,1,"Expected a single resident embedding model after indexing");
      assert.equal(embedding[0].digest,models[1].digest);
    }
    return study.contextWindow;
  }
  async function prepare() {
    const version = await inventory();
    // Empty prompt, no scored generation. Check the actual resident model
    // again on both sides of each trial, including the rules arm.
    await call("/api/generate",{model,prompt:"",stream:false,keep_alive:"30m"});
    await verifyWindow(false);
    return version;
  }
  return {inventory,verifyWindow,prepare};
}
