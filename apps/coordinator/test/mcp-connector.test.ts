import assert from "node:assert/strict";
import {test} from "node:test";
import {AjvJsonSchemaValidator} from "@modelcontextprotocol/client/validators/ajv";
import type {Tool} from "@modelcontextprotocol/client";
import {checkMcpCatalogStream,encodeMcpCatalog,readMcpCatalog} from "../src/mcp-catalog.js";
import {normalizeCatalogTools,normalizeMcpServerInput} from "../src/mcp.js";
import type {McpCatalogTool} from "../src/types.js";

const read = {name:"lookup",inputSchema:{type:"object" as const},
  annotations:{readOnlyHint:true,openWorldHint:false}};
const other = {...read,name:"lookup_more"};
const image = "example.invalid/lookup@sha256:"+"a".repeat(64);

test("HTTP, WASI and container catalogs preserve valid output schema roots and hints",()=>{
  for (const outputSchema of [{},{type:"string"},{type:"array",items:{type:"number"}},
    {$schema:"https://json-schema.org/draft-07/schema#",type:"object",required:["total"]},
    {$schema:"https://json-schema.org/draft/2019-09/schema",anyOf:[{type:"null"},{type:"string"}]},
    {$schema:"https://json-schema.org/draft/2020-12/schema",type:"array",prefixItems:[{type:"object"}]}]) {
    const tool = {...read,outputSchema};
    for (const transport of ["http","wasi","container"] as const) {
      const local = transport==="http" ? null : normalizeMcpServerInput({
        name:"Local",namespace:"stock",transport,sandbox:transport==="wasi"
          ? {tool,moduleBase64:"AGFzbQEAAAA="} : {tool,image,command:["/lookup"]}});
      const tools = local?.catalog ?? normalizeCatalogTools("stock",[tool]);
      const catalog = readMcpCatalog(encodeMcpCatalog(tools),transport,local?.sandbox);
      assert.equal(catalog.issue,undefined);
      assert.deepEqual(catalog.tools[0]?.outputSchema,outputSchema);
      assert.deepEqual(catalog.tools[0]?.annotations,read.annotations);
    }
  }
});

test("one invalid definition withholds the complete catalog on install, save and reload",()=>{
  const tools = normalizeCatalogTools("stock",[read,other]);
  const cached = encodeMcpCatalog(tools);
  for (const change of [
    ...["","#","http://json-schema.org/schema#","https://example.invalid/schema"].map($schema=>({outputSchema:{$schema}})),
    {outputSchema:{type:"invalid"}},{outputSchema:{required:["a","a"]}},
    {outputSchema:{type:"array",items:{minimum:"0"}}},{outputSchema:{properties:{key:7}}},
    {outputSchema:{$schema:"https://example.invalid/unsupported",type:"object"}},
    {outputSchema:{type:"string",description:"\udfff"}},{annotations:{title:1}},
    {annotations:{readOnlyHint:"true"}},{annotations:{destructiveHint:0}},
    {annotations:{idempotentHint:[]}},{annotations:{openWorldHint:null}},
  ]) {
    assert.throws(()=>normalizeCatalogTools("stock",[read,{...other,...change} as Tool]));
    for (const transport of ["wasi","container"] as const) {
      const tool = {...read,...change};
      assert.throws(()=>normalizeMcpServerInput({name:"Local",namespace:"stock",transport,
        sandbox:transport==="wasi" ? {tool,moduleBase64:"AGFzbQEAAAA="} : {tool,image,command:["/lookup"]}}));
    }
    assert.throws(()=>encodeMcpCatalog([tools[0]!,{...tools[1]!,...change}]));
    const rows = JSON.parse(cached) as McpCatalogTool[];
    Object.assign(rows[1]!,change);
    const denied = readMcpCatalog(JSON.stringify(rows),"http");
    assert.deepEqual(denied.tools,[]);
    assert.match(denied.issue!,/обновите каталог/);
  }
  for (const raw of [
    cached.replace('"readOnlyHint":true','"readOnlyHint":false,"readOnlyHint":true'),
    cached.replace('"outputSchema":null','"outputSchema":{"maximum":1e999}'),
  ]) {
    assert.notEqual(raw,cached);
    assert.deepEqual(readMcpCatalog(raw,"http").tools,[]);
  }
});

test("local meta-validation accepts the dialects of the pinned SDK without rewriting them",()=>{
  // Only compile the constant fixtures below. Gateway admission uses the meta-schemas.
  const sdk = new AjvJsonSchemaValidator();
  for (const version of ["draft-06","draft-07","draft/2019-09","draft/2020-12"]) {
    for (const protocol of ["http","https"]) for (const fragment of ["","#"]) {
      const $schema = protocol+"://json-schema.org/"+version+"/schema"+fragment;
      const outputSchema = {$schema,type:"string"};
      const inputSchema = {...read.inputSchema,$schema};
      const validate = sdk.getValidator(outputSchema);
      assert.ok(validate("ok").valid);
      assert.equal(validate(1).valid,false);
      const [entry] = normalizeCatalogTools("stock",[{...read,inputSchema,outputSchema}]);
      assert.equal(entry?.outputSchema?.$schema,$schema);
      assert.equal(entry?.inputSchema.$schema,$schema);
      assert.throws(()=>normalizeCatalogTools("stock",[{...read,outputSchema:{$schema,required:[false]}}]));
    }
  }
});

test("reading an isolated catalog checks the stored profile even when the cache is empty",()=>{
  const {catalog,sandbox} = normalizeMcpServerInput({name:"Local",namespace:"stock",transport:"wasi",
    sandbox:{tool:read,moduleBase64:"AGFzbQEAAAA="}});
  assert.ok(sandbox);
  const invalid = {...sandbox,tool:{...sandbox.tool,outputSchema:{required:"unverified"}}};
  for (const text of [encodeMcpCatalog(catalog),"[]"]) {
    const snapshot = readMcpCatalog(text,"wasi",invalid);
    assert.match(snapshot.issue!,/заново/);
    assert.deepEqual(snapshot.tools,[]);
  }
});

test("only direct-call compatible definitions can be saved or restored",()=>{
  const [tool] = normalizeCatalogTools("stock",[read]);
  const [cached] = JSON.parse(encodeMcpCatalog([tool!]));
  const local = normalizeMcpServerInput({name:"Local",namespace:"stock",transport:"wasi",
    sandbox:{tool:read,moduleBase64:"AGFzbQEAAAA="}});
  for (const execution of [{taskSupport:"required"},{taskSupport:"PRIVATE"},{taskSupport:false},null,[]]) {
    const raw = {...read,execution};
    assert.throws(()=>normalizeCatalogTools("stock",[raw as unknown as Tool]),error =>
      error instanceof Error && /режим/.test(error.message) && !error.message.includes("PRIVATE"));
    assert.throws(()=>normalizeMcpServerInput({name:"Local",namespace:"stock",transport:"wasi",
      sandbox:{tool:raw,moduleBase64:"AGFzbQEAAAA="}}));
    const incompatible = {...tool!,execution};
    assert.throws(()=>encodeMcpCatalog([incompatible]));
    const text = JSON.stringify([{...cached,execution}]);
    assert.deepEqual(readMcpCatalog(text,"http").tools,[]);
    assert.deepEqual(readMcpCatalog(text,"wasi",local.sandbox).tools,[]);
  }
});

test("the HTTP catalog upgrade leaves verified local tools at the description limit available",()=>{
  const local = normalizeMcpServerInput({name:"Local",namespace:"stock",transport:"wasi",
    sandbox:{tool:{...read,description:"x".repeat(8000)},moduleBase64:"AGFzbQEAAAA="}});
  const legacy = JSON.stringify(local.catalog.map(tool=>({catalogFormat:"complete.v1",...tool})));
  assert.deepEqual(readMcpCatalog(legacy,"wasi",local.sandbox).tools,local.catalog);
  assert.match(readMcpCatalog(legacy,"http").issue!,/обновите каталог/);
});

test("task-only execution on a second JSON-RPC result is rejected before SDK normalization",()=>{
  const control = new AbortController();
  const check = checkMcpCatalogStream("application/json",control);
  const messages = [read,{...other,execution:{taskSupport:"required"}}].map((tool,id)=>
    ({jsonrpc:"2.0",id,result:{tools:[tool]}}));
  check(Buffer.from(JSON.stringify(messages)));
  assert.throws(()=>check(),/режим задач/);
  assert.equal(control.signal.aborted,true);
});

test("SDK discovery refuses lossy numbers in JSON and SSE definitions",()=>{
  for (const value of ["9007199254740993","1e-999","0.10000000000000001"]) {
    const data = '{"jsonrpc":"2.0","result":{"tools":[{"name":"lookup","inputSchema":{"type":"object","enum":['+value+']}}]}}';
    for (const type of ["application/json","text/event-stream"]) {
      const abort = new AbortController();
      const check = checkMcpCatalogStream(type,abort);
      assert.throws(()=>{
        check(Buffer.from(type==="application/json" ? data : "data: "+data+"\n\n"));
        check();
      });
      assert.ok(abort.signal.aborted);
    }
  }
});
